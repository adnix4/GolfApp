import { useMemo, useState } from 'react';
import { View, Text, TextInput, Pressable, ScrollView, StyleSheet, RefreshControl } from 'react-native';
import { useRouter } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useTheme, useClasses, Heading, Button, AsyncSection, StatusPill, FormModal, MoneyInput } from '@gfp/ui';
import { formatDate, formatDateOnly, formatCentsShort, dollarsToCents, FORMAT_LABELS } from '@gfp/shared-types';
import { fontSize, neutral, radius, spacing, status } from '@gfp/theme';
import { useAuth } from '@/lib/auth';
import { useResponsive } from '@/lib/responsive';
import { superAdminApi, type SetupKind, type SetupRequest, type SetupStatus } from '@/lib/api';
import { superAdminKeys, useAllOrganizations, useAllSetupRequests, useOrgDetail } from '@/lib/queries';
import { SETUP_STATUS_LABELS, emptySetupForm, setupAskFromForm, setupPaymentLine, type SetupFormState } from '@/lib/setupForm';
import { confirmAction } from '@/lib/confirmAction';
import { alertFailure } from '@/lib/dialog';
import { friendlyApiError } from '@/lib/errors';
import { SetupDetailsFields } from '@/components/SetupDetailsFields';

type Filter = 'Open' | 'Completed' | 'Cancelled' | 'All';
const OPEN: SetupStatus[] = ['AwaitingPayment', 'Paid', 'InProgress'];

const STATUS_COLOR: Record<SetupStatus, string> = {
  AwaitingPayment: status.warning,
  Paid:            status.infoText,
  InProgress:      '#5b2c87',
  Completed:       status.successText,
  Cancelled:       neutral.greyFill,
};

/**
 * Super Admin → Setup requests: the paid "Have GFP set this up" queue.
 * Mark paid (offline / waived) → Start (opens the org in a support session
 * with the create form filled in from the request) → Mark complete (links
 * what was built and emails the organizer).
 */
export default function SetupRequestsScreen() {
  const theme = useTheme();
  const c     = useClasses();
  const { pagePadding } = useResponsive();
  const queryClient = useQueryClient();
  const query = useAllSetupRequests();
  const [filter, setFilter]   = useState<Filter>('Open');
  const [creating, setCreating] = useState(false);
  const [completing, setCompleting] = useState<SetupRequest | null>(null);

  const all = useMemo(() => query.data ?? [], [query.data]);
  const counts: Record<Filter, number> = {
    Open:      all.filter(r => OPEN.includes(r.status)).length,
    Completed: all.filter(r => r.status === 'Completed').length,
    Cancelled: all.filter(r => r.status === 'Cancelled').length,
    All:       all.length,
  };
  const shown = all.filter(r =>
    filter === 'All' ? true : filter === 'Open' ? OPEN.includes(r.status) : r.status === filter);

  const refresh = () => queryClient.invalidateQueries({ queryKey: superAdminKeys.setupRequests });

  return (
    <ScrollView style={c.screen} contentContainerStyle={{ padding: pagePadding, paddingBottom: 60 }}
      refreshControl={<RefreshControl refreshing={query.isFetching && !query.isPending} onRefresh={refresh} />}>
      <View style={styles.headRow}>
        <View style={{ flex: 1, minWidth: 220 }}>
          <Heading level={1} style={[styles.pageTitle, { color: theme.colors.primary }]}>Setup requests</Heading>
          <Text style={[styles.pageSub, { color: theme.mutedText }]}>
            Organizers who paid GFP to set up an event or league. Start one to build it in their account; mark it complete to email them.
          </Text>
        </View>
        <Button label="+ New request" size="sm" onPress={() => setCreating(true)} />
      </View>

      <View accessibilityRole="tablist" style={styles.filters}>
        {(['Open', 'Completed', 'Cancelled', 'All'] as Filter[]).map(f => {
          const on = f === filter;
          return (
            <Pressable key={f} accessibilityRole="tab" aria-selected={on} onPress={() => setFilter(f)}
              style={[styles.filter, { borderColor: theme.colors.accent }, on && { backgroundColor: theme.colors.primary }]}>
              <Text style={[styles.filterText, { color: on ? theme.buttonLabel : theme.colors.primary }]}>{f} ({counts[f]})</Text>
            </Pressable>
          );
        })}
      </View>

      <AsyncSection
        loading={query.isPending}
        error={query.error ? friendlyApiError(query.error) : null}
        empty={shown.length === 0 ? (filter === 'Open' ? 'No open requests.' : 'Nothing here.') : null}
        onRetry={() => query.refetch()}
      >
        {shown.map(r => <RequestCard key={r.id} r={r} onChanged={refresh} onComplete={() => setCompleting(r)} />)}
      </AsyncSection>

      {creating && <NewRequestModal onClose={() => setCreating(false)} onCreated={() => { setCreating(false); setFilter('Open'); void refresh(); }} />}
      {completing && <CompleteModal r={completing} onClose={() => setCompleting(null)} onDone={() => { setCompleting(null); void refresh(); }} />}
    </ScrollView>
  );
}

function RequestCard({ r, onChanged, onComplete }: { r: SetupRequest; onChanged: () => void; onComplete: () => void }) {
  const theme  = useTheme();
  const router = useRouter();
  const { startSupport } = useAuth();
  const [busy, setBusy] = useState(false);
  const noun = r.kind === 'Event' ? 'event' : 'league';

  async function run(title: string, fn: () => Promise<unknown>) {
    setBusy(true);
    try { await fn(); onChanged(); }
    catch (e) { alertFailure(title, e); }
    finally { setBusy(false); }
  }

  function markPaid(via: 'Offline' | 'Waived') {
    confirmAction(
      via === 'Offline' ? 'Record payment received?' : 'Waive the fee?',
      via === 'Offline'
        ? `Record ${formatCentsShort(r.priceCents)} from ${r.orgName} as paid by check, cash or invoice. Any open card payment is cancelled.`
        : `Set up “${r.title}” for ${r.orgName} at no charge. Any open card payment is cancelled.`,
      note => run("Couldn't mark it paid", () => superAdminApi.markSetupPaid(r.id, via, note.trim() || undefined)),
      via === 'Offline' ? 'Record payment' : 'Waive fee',
      { input: { label: via === 'Offline' ? 'Reference (optional)' : 'Reason (optional)', placeholder: via === 'Offline' ? 'e.g. check #1042' : 'e.g. pilot partner', maxLength: 500 }, payment: true },
    );
  }

  function start() {
    confirmAction(
      `Open ${r.orgName} to build it?`,
      `You'll work in ${r.orgName}'s account for up to an hour, with the Create ${r.kind} form filled in from this request. ` +
        'Every change is saved to their account and logged.',
      async () => {
        setBusy(true);
        try {
          await superAdminApi.startSetupRequest(r.id);
          onChanged();
          await startSupport(r.orgId, `Setup request: ${r.title}`);
          router.push(`/(app)/${r.kind === 'Event' ? 'events' : 'leagues'}?setup=${r.id}` as never);
        } catch (e) {
          alertFailure(`Couldn't start the ${noun} setup`, e);
        } finally {
          setBusy(false);
        }
      },
      r.status === 'InProgress' ? 'Continue' : 'Start',
    );
  }

  function cancel() {
    confirmAction(
      'Cancel this request?',
      r.paidVia === 'Card'
        ? `“${r.title}” was paid by card. Cancelling doesn't refund it: refund ${formatCentsShort(r.priceCents)} in the Stripe dashboard too.`
        : `“${r.title}” for ${r.orgName} will be cancelled.`,
      note => run("Couldn't cancel the request", () => superAdminApi.cancelSetupRequest(r.id, note.trim() || undefined)),
      'Cancel request',
      { destructive: true, kind: 'warning', input: { label: 'Note (optional)', maxLength: 500 } },
    );
  }

  const e = r.event, l = r.league;
  const facts: string[] = e
    ? [e.format && (FORMAT_LABELS[e.format] ?? e.format), e.preferredDate && `Preferred ${formatDateOnly(e.preferredDate)}`,
       e.courseName, e.courseLocation, e.expectedTeams && `${e.expectedTeams} teams`,
       e.entryFeeCents != null && (e.entryFeeCents > 0 ? `${formatCentsShort(e.entryFeeCents)} per golfer` : 'Free')].filter(Boolean) as string[]
    : l
    ? [l.format, l.handicapSystem && `${l.handicapSystem} handicaps`, l.expectedMembers && `${l.expectedMembers} members`,
       l.flights && `${l.flights} flights`, l.roundDay && `${l.roundDay}s`, l.holes && `${l.holes} holes`,
       l.seasonStart && `${formatDateOnly(l.seasonStart)} – ${l.seasonEnd ? formatDateOnly(l.seasonEnd) : '?'}`,
       l.duesCents != null && l.duesCents > 0 && `${formatCentsShort(l.duesCents)} dues`].filter(Boolean) as string[]
    : [];
  const notes = e?.notes ?? l?.notes;

  return (
    <View style={[styles.card, { borderColor: theme.colors.accent }]}>
      <View style={styles.cardHead}>
        <View style={{ flex: 1, minWidth: 200 }}>
          <Heading level={2} style={[styles.cardTitle, { color: theme.colors.primary }]}>{r.title}</Heading>
          <Text style={[styles.meta, { color: theme.mutedText }]}>
            {r.kind} setup · {r.orgName} · requested {formatDate(r.createdAt)}
          </Text>
        </View>
        <StatusPill color={STATUS_COLOR[r.status]} label={SETUP_STATUS_LABELS[r.status]} textTransform="none" />
      </View>

      <Text style={[styles.line, { color: theme.colors.primary }]}>{setupPaymentLine(r)}</Text>
      <Text style={[styles.line, { color: theme.colors.primary }]}>
        {r.contactName} · {r.contactEmail}{r.contactPhone ? ` · ${r.contactPhone}` : ''}
      </Text>
      {facts.length > 0 && <Text style={[styles.line, { color: theme.mutedText }]}>{facts.join(' · ')}</Text>}
      {!!notes && <Text style={[styles.quote, { color: theme.colors.primary, borderLeftColor: theme.colors.accent }]}>{notes}</Text>}
      {!!r.adminNotes && <Text style={[styles.adminNotes, { color: theme.mutedText }]}>{r.adminNotes}</Text>}

      <View style={styles.actions}>
        {r.status === 'AwaitingPayment' && <>
          <Button label="Record payment" size="sm" variant="secondary" onPress={() => markPaid('Offline')} disabled={busy} />
          <Button label="Waive fee" size="sm" variant="secondary" onPress={() => markPaid('Waived')} disabled={busy} />
        </>}
        {(r.status === 'Paid' || r.status === 'InProgress') &&
          <Button label={r.status === 'Paid' ? 'Start' : 'Continue building'} size="sm" onPress={start} loading={busy} />}
        {r.status === 'InProgress' && <Button label="Mark complete" size="sm" variant="secondary" onPress={onComplete} disabled={busy} />}
        {OPEN.includes(r.status) && <Button label="Cancel" size="sm" variant="danger" onPress={cancel} disabled={busy} />}
      </View>
    </View>
  );
}

/** Links what was built (one of the org's events or leagues) and emails the organizer. */
function CompleteModal({ r, onClose, onDone }: { r: SetupRequest; onClose: () => void; onDone: () => void }) {
  const theme  = useTheme();
  const c      = useClasses();
  const detail = useOrgDetail(r.orgId, true);
  const options = (r.kind === 'Event'
    ? (detail.data?.events ?? []).map(e => ({ id: e.id, name: e.name, sub: `${e.eventCode} · ${e.status}` }))
    : (detail.data?.leagues ?? []).map(l => ({ id: l.id, name: l.name, sub: l.format })));
  const guess = options.find(o => o.name.trim().toLowerCase() === r.title.trim().toLowerCase())?.id ?? null;
  const [picked, setPicked]   = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [saving, setSaving]   = useState(false);
  const [error, setError]     = useState<string | null>(null);
  const chosen = picked ?? guess;

  async function submit() {
    if (!chosen) { setError(`Choose the ${r.kind.toLowerCase()} you set up.`); return; }
    setSaving(true); setError(null);
    try {
      await superAdminApi.completeSetupRequest(r.id, {
        ...(r.kind === 'Event' ? { eventId: chosen } : { leagueId: chosen }),
        ...(message.trim() ? { message: message.trim() } : {}),
      });
      onDone();
    } catch (e) {
      setError(friendlyApiError(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    // Wait for a fresh list: a cached one can predate what was just built.
    <FormModal visible title={`Complete “${r.title}”`} onClose={onClose} onSubmit={submit} loading={saving}
      submitDisabled={detail.isFetching} submitLabel="Complete and email the organizer" maxWidth={520}>
      <Text style={[styles.line, { color: theme.mutedText }]}>
        Which of {r.orgName}'s {r.kind === 'Event' ? 'events' : 'leagues'} did you set up? {r.contactName} ({r.contactEmail}) gets an email with a link to it.
      </Text>
      <View accessibilityRole="radiogroup" accessibilityLabel={`${r.kind} set up`} style={{ marginTop: spacing[2] }}>
        {detail.isFetching && options.length === 0 && <Text style={[styles.line, { color: theme.mutedText }]}>Loading…</Text>}
        {!detail.isFetching && options.length === 0 && (
          <Text style={[styles.line, { color: status.warningText }]}>
            {r.orgName} has no {r.kind === 'Event' ? 'events' : 'leagues'} yet. Start the request and create it first.
          </Text>
        )}
        {options.map(o => {
          const on = o.id === chosen;
          return (
            <Pressable key={o.id} accessibilityRole="radio" aria-checked={on} onPress={() => setPicked(o.id)}
              style={[styles.option, { borderColor: on ? theme.colors.primary : theme.colors.accent }, on && { borderWidth: 2 }]}>
              <Text style={[styles.optionName, { color: theme.colors.primary }]}>{o.name}</Text>
              <Text style={[styles.meta, { color: theme.mutedText }]}>{o.sub}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text style={c.fieldLabel}>Note to the organizer (optional)</Text>
      <TextInput accessibilityLabel="Note to the organizer" style={[c.input, styles.multi]} multiline maxLength={2000}
        value={message} onChangeText={setMessage} placeholderTextColor={neutral.placeholder}
        placeholder="e.g. Sponsors are on holes 3 and 7; open registration when you're ready." />
      {!!error && <Text accessibilityRole="alert" style={[c.errorText, { marginTop: spacing[3] }]}>{error}</Text>}
    </FormModal>
  );
}

/** A request taken by phone or email, entered for the organizer. */
function NewRequestModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const theme = useTheme();
  const c     = useClasses();
  const orgs  = useAllOrganizations();
  const [orgSearch, setOrgSearch] = useState('');
  const [orgId, setOrgId]   = useState<string | null>(null);
  const [kind, setKind]     = useState<SetupKind>('Event');
  const [form, setForm]     = useState<SetupFormState>(() => emptySetupForm('Event'));
  const [contactName, setContactName]   = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [price, setPrice]   = useState('');
  const [paidVia, setPaidVia] = useState<'Card' | 'Offline' | 'Waived'>('Card');
  const [note, setNote]     = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError]   = useState<string | null>(null);

  const matches = (orgs.data ?? []).filter(o =>
    !orgSearch.trim() || `${o.name} ${o.slug}`.toLowerCase().includes(orgSearch.trim().toLowerCase())).slice(0, 8);
  const org = orgs.data?.find(o => o.id === orgId);

  function switchKind(k: SetupKind) { setKind(k); setForm(f => ({ ...emptySetupForm(k), name: f.name, phone: f.phone, notes: f.notes })); }
  function set<K extends keyof SetupFormState>(key: K, value: SetupFormState[K]) { setForm(prev => ({ ...prev, [key]: value })); }

  async function submit() {
    if (!orgId) { setError('Choose the organization.'); return; }
    if (!contactName.trim() || !/^\S+@\S+\.\S+$/.test(contactEmail.trim())) { setError('Enter the contact’s name and email.'); return; }
    const { ask, error: problem } = setupAskFromForm(kind, form);
    if (!ask) { setError(problem ?? 'Check the form.'); return; }
    setSaving(true); setError(null);
    try {
      await superAdminApi.createSetupRequest(orgId, {
        request: ask, contactName: contactName.trim(), contactEmail: contactEmail.trim(),
        paidVia: paidVia === 'Card' ? null : paidVia,
        priceCents: price.trim() ? dollarsToCents(price) : null,
        note: note.trim() || null,
      });
      onCreated();
    } catch (e) {
      setError(friendlyApiError(e));
    } finally {
      setSaving(false);
    }
  }

  const seg = (label: string, on: boolean, onPress: () => void) => (
    <Pressable key={label} accessibilityRole="radio" aria-checked={on} onPress={onPress}
      style={[styles.filter, { borderColor: theme.colors.accent }, on && { backgroundColor: theme.colors.primary }]}>
      <Text style={[styles.filterText, { color: on ? theme.buttonLabel : theme.colors.primary }]}>{label}</Text>
    </Pressable>
  );

  return (
    <FormModal visible title="New setup request" onClose={onClose} onSubmit={submit} loading={saving}
      submitLabel="Add request" maxWidth={600}>
      <Text style={c.fieldLabel}>Organization</Text>
      {org ? (
        <View style={styles.pickedOrg}>
          <Text style={[styles.optionName, { color: theme.colors.primary, flex: 1 }]}>{org.name}</Text>
          <Button label="Change" size="sm" variant="secondary" onPress={() => setOrgId(null)} />
        </View>
      ) : (
        <>
          <TextInput accessibilityLabel="Find an organization" style={c.input} value={orgSearch} onChangeText={setOrgSearch}
            placeholder="Search by name" placeholderTextColor={neutral.placeholder} />
          {matches.map(o => (
            <Pressable key={o.id} accessibilityRole="button" accessibilityLabel={`Choose ${o.name}`} onPress={() => setOrgId(o.id)}
              style={[styles.option, { borderColor: theme.colors.accent }]}>
              <Text style={[styles.optionName, { color: theme.colors.primary }]}>{o.name}</Text>
              <Text style={[styles.meta, { color: theme.mutedText }]}>{o.slug}</Text>
            </Pressable>
          ))}
        </>
      )}

      <Text style={c.fieldLabel}>What to set up</Text>
      <View accessibilityRole="radiogroup" accessibilityLabel="What to set up" style={styles.filters}>
        {seg('Event', kind === 'Event', () => switchKind('Event'))}
        {seg('League', kind === 'League', () => switchKind('League'))}
      </View>

      <View style={styles.row}>
        <View style={styles.cell}>
          <Text style={c.fieldLabel}>Contact name</Text>
          <TextInput accessibilityLabel="Contact name" style={c.input} value={contactName} onChangeText={setContactName} maxLength={200} />
        </View>
        <View style={styles.cell}>
          <Text style={c.fieldLabel}>Contact email</Text>
          <TextInput accessibilityLabel="Contact email" style={c.input} value={contactEmail} onChangeText={setContactEmail}
            maxLength={256} keyboardType="email-address" autoCapitalize="none" />
        </View>
      </View>

      <SetupDetailsFields kind={kind} form={form} onChange={set} />

      <Text style={c.fieldLabel}>Payment</Text>
      <View accessibilityRole="radiogroup" accessibilityLabel="Payment" style={styles.filters}>
        {seg('Organizer pays by card', paidVia === 'Card', () => setPaidVia('Card'))}
        {seg('Paid offline', paidVia === 'Offline', () => setPaidVia('Offline'))}
        {seg('No charge', paidVia === 'Waived', () => setPaidVia('Waived'))}
      </View>
      {paidVia !== 'Waived' && (
        <>
          <Text style={c.fieldLabel}>Price</Text>
          <MoneyInput accessibilityLabel="Price, dollars" style={[c.input, { maxWidth: 200 }]} value={price} onChangeText={setPrice}
            placeholder="Current price" placeholderTextColor={neutral.placeholder} />
        </>
      )}
      <Text style={c.fieldLabel}>Note (optional, Super Admin only)</Text>
      <TextInput accessibilityLabel="Note" style={c.input} value={note} onChangeText={setNote} maxLength={2000}
        placeholder="e.g. called 12/24, check in the mail" placeholderTextColor={neutral.placeholder} />
      {!!error && <Text accessibilityRole="alert" style={[c.errorText, { marginTop: spacing[3] }]}>{error}</Text>}
    </FormModal>
  );
}

const styles = StyleSheet.create({
  headRow:    { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start', gap: spacing[3] },
  pageTitle:  { fontSize: fontSize.display, fontWeight: '900', marginBottom: spacing[1] },
  pageSub:    { fontSize: fontSize.md, marginBottom: spacing[4] },
  filters:    { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2], marginBottom: spacing[4] },
  filter:     { borderWidth: 1, borderRadius: radius.md, paddingVertical: spacing[2], paddingHorizontal: spacing[3] },
  filterText: { fontSize: fontSize.sm, fontWeight: '700' },
  card:       { backgroundColor: '#fff', borderWidth: 1, borderRadius: radius.lg, padding: spacing[4], marginBottom: spacing[3] },
  cardHead:   { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start', gap: spacing[2], marginBottom: spacing[2] },
  cardTitle:  { fontSize: fontSize.lg, fontWeight: '800' },
  meta:       { fontSize: fontSize.sm, marginTop: spacing[0.5] },
  line:       { fontSize: fontSize.sm, marginTop: spacing[1] },
  quote:      { fontSize: fontSize.sm, marginTop: spacing[2], borderLeftWidth: 3, paddingLeft: spacing[2], fontStyle: 'italic' },
  adminNotes: { fontSize: fontSize.xs, marginTop: spacing[2] },
  actions:    { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2], marginTop: spacing[3] },
  option:     { borderWidth: 1, borderRadius: radius.md, padding: spacing[3], marginTop: spacing[2] },
  optionName: { fontSize: fontSize.md, fontWeight: '700' },
  pickedOrg:  { flexDirection: 'row', alignItems: 'center', gap: spacing[2] },
  multi:      { minHeight: 70, textAlignVertical: 'top' },
  row:        { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[3] },
  cell:       { flexGrow: 1, flexShrink: 1, flexBasis: 200 },
});
