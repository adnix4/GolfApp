import { createElement, useEffect, useRef, useState } from 'react';
import { View, Text, TextInput, Pressable, ScrollView, Switch, StyleSheet } from 'react-native';
import { useRouter } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useTheme, useClasses, AsyncSection, Heading, LiveRegion, PrimaryButton, SecondaryButton } from '@gfp/ui';
import { useTimedMessage } from '@gfp/shared-types';
import { fontSize, minTouchTarget, neutral, radius, spacing, status } from '@gfp/theme';
import { leagueEmailsApi, type LeagueEmail } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { friendlyApiError } from '@/lib/errors';
import { insertToken, sameDraft, type EmailDraft, type TextSelection } from '@/lib/leagueEmails';
import { orgKeys, useLeagueEmailPreview, useLeagueEmails } from '@/lib/queries';
import { useResponsive } from '@/lib/responsive';
import { useDocumentTitle } from '@/lib/useDocumentTitle';
import { SaveStatus } from '@/components/SaveStatus';

// The wording of the emails league golfers get (D25). One set per
// organization, used by all its leagues; the API supplies the built-in wording
// for an email nobody has changed.
export default function LeagueEmailsScreen() {
  const theme  = useTheme();
  const c      = useClasses();
  const router = useRouter();
  const { pagePadding } = useResponsive();
  const emails = useLeagueEmails();
  const [selected, setSelected] = useState<string | null>(null);
  // Kept per email, so looking at another one doesn't lose unsaved words.
  const [drafts, setDrafts] = useState<Record<string, EmailDraft>>({});
  useDocumentTitle('GFP League Emails');

  const templates = emails.data?.templates ?? [];
  const current   = templates.find(t => t.triggerType === selected) ?? templates[0];

  return (
    <ScrollView style={c.screen} contentContainerStyle={{ padding: pagePadding, paddingBottom: spacing[10] }} keyboardShouldPersistTaps="handled">
      <Pressable accessibilityRole="button" style={styles.back}
        onPress={() => (router.canGoBack() ? router.back() : router.replace('/(app)/leagues'))}>
        <Text style={{ color: theme.actionText, fontSize: fontSize.lg }}>← Back</Text>
      </Pressable>
      <Heading level={1} style={c.title}>League Emails</Heading>
      <Text style={[c.muted, styles.intro]}>
        What your golfers are emailed, in all your leagues. Your logo and brand color are added for you.
      </Text>

      <AsyncSection loading={emails.isPending} error={emails.error ? friendlyApiError(emails.error) : null} onRetry={() => { emails.refetch(); }}>
        {emails.data?.canSend === false && (
          <View style={styles.notice}>
            <Text style={{ color: theme.statusText.warning, fontSize: fontSize.md }}>
              Email isn't switched on for this GFP server yet, so none of these are being sent. You can still set up the wording.
            </Text>
          </View>
        )}

        <View accessibilityRole="radiogroup" accessibilityLabel="Email to edit" style={styles.tabs}>
          {templates.map(t => {
            const active = t === current;
            return (
              <Pressable key={t.triggerType} accessibilityRole="radio" aria-checked={active}
                accessibilityLabel={t.isActive ? t.name : `${t.name}, off`}
                onPress={() => setSelected(t.triggerType)}
                style={[styles.tab, { borderColor: theme.colors.accent }, active && { backgroundColor: theme.colors.primary }]}>
                <Text style={[styles.tabText, { color: active ? theme.buttonLabel : theme.colors.primary }]}>
                  {t.name}{t.isActive ? '' : ' (off)'}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {current && (
          <EmailEditor key={current.triggerType} email={current} canSend={emails.data!.canSend}
            draft={drafts[current.triggerType] ?? current}
            onChange={draft => setDrafts(prev => ({ ...prev, [current.triggerType]: draft }))} />
        )}
      </AsyncSection>
    </ScrollView>
  );
}

function EmailEditor({ email, canSend, draft, onChange }: {
  email: LeagueEmail; canSend: boolean; draft: EmailDraft; onChange: (draft: EmailDraft) => void;
}) {
  const theme = useTheme();
  const c     = useClasses();
  const { user } = useAuth();
  const { isDesktop } = useResponsive();
  const queryClient = useQueryClient();

  const [saving, setSaving]       = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saved = useTimedMessage<string>();

  // Where "+ First name" goes: the field and cursor last used.
  const target = useRef<{ field: 'subject' | 'message'; at: TextSelection }>({
    field: 'message', at: { start: draft.message.length, end: draft.message.length },
  });

  const unsaved  = !sameDraft(draft, email);
  const standard = draft.subject === email.defaultSubject && draft.message === email.defaultMessage;

  function change(part: Partial<EmailDraft>) {
    setSaveError(null);
    saved.clear();
    onChange({ subject: draft.subject, message: draft.message, isActive: draft.isActive, ...part });
  }

  function addToken(name: string) {
    const { field, at } = target.current;
    const { text, cursor } = insertToken(draft[field], at, name);
    target.current = { field, at: { start: cursor, end: cursor } };
    change({ [field]: text });
  }

  async function save() {
    if (!draft.subject.trim() || !draft.message.trim()) {
      setSaveError(draft.subject.trim() ? 'Write a message.' : 'Write a subject.');
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const next = await leagueEmailsApi.save(email.triggerType, { subject: draft.subject, message: draft.message, isActive: draft.isActive });
      queryClient.setQueryData<{ canSend: boolean; templates: LeagueEmail[] }>(orgKeys.leagueEmails, old =>
        old && { ...old, templates: old.templates.map(t => (t.triggerType === next.triggerType ? next : t)) });
      onChange({ subject: next.subject, message: next.message, isActive: next.isActive });
      saved.show(next.isActive ? 'Saved. Golfers get this wording from now on.' : 'Saved. This email is off.');
    } catch (e) {
      setSaveError(friendlyApiError(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <View style={[styles.columns, isDesktop && styles.columnsWide]}>
      <View style={[styles.card, isDesktop && styles.half]}>
        <Heading level={2} style={[styles.cardTitle, { color: theme.colors.primary }]}>{email.name}</Heading>
        <View style={styles.switchRow}>
          <Text style={[c.muted, styles.sentWhen]}>{email.sentWhen}</Text>
          <Switch accessibilityLabel={`Send the ${email.name} email`} value={draft.isActive} disabled={saving}
            onValueChange={isActive => change({ isActive })} trackColor={{ true: theme.colors.primary }} />
        </View>
        {!draft.isActive && <Text style={{ color: theme.statusText.warning }}>Off: golfers are not sent this email.</Text>}

        <Text style={c.fieldLabel}>Subject</Text>
        <TextInput accessibilityLabel="Subject" style={c.input} value={draft.subject} maxLength={200} editable={!saving}
          onChangeText={subject => change({ subject })}
          onSelectionChange={e => { target.current = { field: 'subject', at: e.nativeEvent.selection }; }} />

        <Text style={c.fieldLabel}>Message</Text>
        <TextInput accessibilityLabel="Message" style={[c.input, styles.message]} value={draft.message} maxLength={5000} editable={!saving} multiline
          onChangeText={message => change({ message })}
          onSelectionChange={e => { target.current = { field: 'message', at: e.nativeEvent.selection }; }} />

        <Text style={c.fieldLabel}>Add a detail</Text>
        <Text style={c.fieldHint}>Each golfer's own details are filled in where you put these.</Text>
        <View style={styles.chips}>
          {email.tokens.map(t => (
            <Pressable key={t.name} accessibilityRole="button" accessibilityLabel={`Add ${t.label}`} disabled={saving}
              onPress={() => addToken(t.name)} style={[styles.chip, { borderColor: theme.colors.accent }]}>
              <Text style={{ color: theme.colors.primary, fontSize: fontSize.sm }}>+ {t.label}</Text>
            </Pressable>
          ))}
        </View>

        <View style={styles.actions}>
          <PrimaryButton label="Save" onPress={save} loading={saving} disabled={!unsaved} />
          {unsaved && <SecondaryButton label="Undo changes" disabled={saving}
            onPress={() => change({ subject: email.subject, message: email.message, isActive: email.isActive })} />}
          {!standard && <SecondaryButton label="Use GFP's wording" disabled={saving}
            onPress={() => change({ subject: email.defaultSubject, message: email.defaultMessage })} />}
        </View>
        <SaveStatus saved={saved.message} error={saveError} />
      </View>

      <View style={[styles.card, isDesktop && styles.half]}>
        <Preview email={email} draft={draft} />
        <TestSend trigger={email.triggerType} draft={draft} canSend={canSend} address={user?.email ?? ''} />
      </View>
    </View>
  );
}

/** The API draws it, with the code that draws the real one, so it can't differ from what golfers get. */
function Preview({ email, draft }: { email: LeagueEmail; draft: EmailDraft }) {
  const theme = useTheme();
  const c     = useClasses();
  const [settled, setSettled] = useState({ subject: draft.subject, message: draft.message });
  useEffect(() => {
    const t = setTimeout(() => setSettled({ subject: draft.subject, message: draft.message }), 400);
    return () => clearTimeout(t);
  }, [draft.subject, draft.message]);
  const preview = useLeagueEmailPreview(email.triggerType, settled.subject, settled.message);

  return (
    <>
      <Heading level={2} style={[styles.cardTitle, { color: theme.colors.primary }]}>Preview</Heading>
      <Text style={c.muted}>With sample details. This is how it arrives.</Text>
      <LiveRegion message={preview.error ? friendlyApiError(preview.error) : null}>
        {preview.error ? <View style={[c.errorBox, styles.previewError]}><Text style={c.errorText}>{friendlyApiError(preview.error)}</Text></View> : null}
      </LiveRegion>
      {preview.data && !preview.error && (
        <>
          <Text style={[styles.previewSubject, { color: theme.colors.primary }]}>{preview.data.subject}</Text>
          {/* sandbox="" lets nothing in it run or navigate. Admin is web only. */}
          {createElement('iframe', { title: 'Email preview', sandbox: '', srcDoc: preview.data.html, style: FRAME })}
        </>
      )}
    </>
  );
}

function TestSend({ trigger, draft, canSend, address }: { trigger: string; draft: EmailDraft; canSend: boolean; address: string }) {
  const c = useClasses();
  const [toEmail, setToEmail] = useState(address);
  const [sending, setSending] = useState(false);
  const [error, setError]     = useState<string | null>(null);
  const sent = useTimedMessage<string>();

  async function send() {
    setError(null);
    sent.clear();
    setSending(true);
    try {
      const res = await leagueEmailsApi.sendTest(trigger, { subject: draft.subject, message: draft.message, toEmail: toEmail.trim() });
      if (res.success) sent.show(res.message); else setError(res.message);
    } catch (e) {
      setError(friendlyApiError(e));
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      <Text style={c.fieldLabel}>Send a test to</Text>
      <View style={styles.testRow}>
        <TextInput accessibilityLabel="Send a test to" style={[c.input, styles.testInput]} value={toEmail} onChangeText={setToEmail}
          keyboardType="email-address" autoCapitalize="none" autoCorrect={false} placeholder="you@example.com" placeholderTextColor={neutral.placeholder} />
        <SecondaryButton label="Send test" onPress={send} loading={sending} disabled={!canSend || !toEmail.trim()} />
      </View>
      <SaveStatus saved={sent.message} error={error} />
    </>
  );
}

const FRAME = { width: '100%', height: 480, border: '1px solid #ddd', borderRadius: 8, background: '#eee' };

const styles = StyleSheet.create({
  back:        { alignSelf: 'flex-start', minHeight: minTouchTarget, justifyContent: 'center' },
  intro:       { fontSize: fontSize.md, marginTop: spacing[1], marginBottom: spacing[4] },
  notice:      { backgroundColor: status.warningBg, borderRadius: radius.md, padding: spacing[3], marginBottom: spacing[4] },
  tabs:        { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2], marginBottom: spacing[4] },
  tab:         { borderWidth: 1, borderRadius: radius.md, paddingHorizontal: spacing[4], minHeight: minTouchTarget, justifyContent: 'center' },
  tabText:     { fontSize: fontSize.md, fontWeight: '600' },
  columns:     { gap: spacing[4] },
  columnsWide: { flexDirection: 'row', alignItems: 'flex-start' },
  half:        { flex: 1 },
  card:        { backgroundColor: '#fff', borderRadius: radius.xl, padding: spacing[5] },
  cardTitle:   { fontSize: fontSize.xl, fontWeight: '800', marginBottom: spacing[1] },
  switchRow:   { flexDirection: 'row', alignItems: 'center', gap: spacing[3] },
  sentWhen:    { flex: 1, fontSize: fontSize.md },
  message:     { minHeight: 260, textAlignVertical: 'top', lineHeight: 22 },
  chips:       { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2] },
  chip:        { borderWidth: 1, borderRadius: radius.md, paddingHorizontal: spacing[3], minHeight: 36, justifyContent: 'center' },
  actions:     { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2], marginTop: spacing[5] },
  previewError:   { marginTop: spacing[3] },
  previewSubject: { fontSize: fontSize.lg, fontWeight: '700', marginTop: spacing[3], marginBottom: spacing[2] },
  testRow:     { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2], alignItems: 'center' },
  testInput:   { flex: 1, minWidth: 200 },
});
