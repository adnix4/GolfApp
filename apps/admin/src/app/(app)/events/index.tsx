import { memo, useCallback, useEffect, useState } from 'react';
import {
  View, Text, Pressable, FlatList, TextInput,
  StyleSheet, ActivityIndicator,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useTheme, useClasses, StatusPill, AsyncSection, PrimaryButton, FormModal, MoneyInput, Heading } from '@gfp/ui';
import {
  FORMAT_OPTIONS, FORMAT_LABELS, FORMAT_HINTS,
  START_OPTIONS, START_LABELS, START_HINTS,
  HOLES_OPTIONS,
  formatDate, centsToDollarsInput,
} from '@gfp/shared-types';
import { eventsApi, setupRequestsApi, BUILT_IN_DEFAULTS, type EventSummary, type CreateEventPayload, type PlatformDefaults } from '@/lib/api';
import { eventPrefill } from '@/lib/setupForm';
import { SetupServiceBar } from '@/components/SetupServiceBar';
import { useAuth } from '@/lib/auth';
import { pickerValuesToIso, toPickerDate, validatePickerDateTime } from '@/lib/dateTime';
import { DateTimePairField } from '@/components/DateTimePairField';
import { eventStatusColor } from '@/lib/eventStatus';
import { friendlyApiError } from '@/lib/errors';
import { useQueryClient } from '@tanstack/react-query';
import { eventKeys, useEventList, usePlatformDefaults } from '@/lib/queries';
import { fontSize, neutral, radius, spacing, status } from '@gfp/theme';

// ── Row component (memoized) ──────────────────────────────────────────────────
// Hoisted so the FlatList renderItem closure doesn't recreate the row tree on
// every parent render. Memo with default referential equality skips the render
// when item + isOpeningReg + handler refs are unchanged — handler refs are
// stable thanks to useCallback in the parent, so a row only re-renders when
// its own EventSummary or its loading flag actually changes.

interface EventRowProps {
  item:               EventSummary;
  isOpeningReg:       boolean;
  onOpenEvent:        (eventId: string) => void;
  onOpenRegistration: (item: EventSummary) => void;
}

const EventRow = memo(function EventRow({
  item, isOpeningReg, onOpenEvent, onOpenRegistration,
}: EventRowProps) {
  const theme = useTheme();
  // The card container is a plain View — not a Pressable — so the Draft
  // "Open Registration" button below can be a sibling Pressable rather than a
  // nested one. On web, RN Pressable renders as <button>, and a <button> nested
  // inside another <button> is invalid DOM (hydration error). The card's main
  // tap target is its own Pressable wrapping just the header + meta.
  return (
    <View style={[styles.card, { backgroundColor: '#fff', borderColor: '#e8e8e8' }]}>
      <Pressable
        onPress={() => onOpenEvent(item.id)}
        accessibilityRole="button"
        accessibilityLabel={`Open event ${item.name}`}
      >
        <View style={styles.cardTop}>
          <Text style={[styles.cardName, { color: theme.colors.primary }]} numberOfLines={1}>
            {item.name}
          </Text>
          <StatusPill color={eventStatusColor(item.status)} label={item.status} />
        </View>
        <View style={styles.cardMeta}>
          <Text style={[styles.metaItem, { color: theme.mutedText }]}>
            {FORMAT_LABELS[item.format] ?? item.format}
          </Text>
          <Text style={[styles.metaItem, { color: theme.mutedText }]}>
            Code: {item.eventCode}
          </Text>
          <Text style={[styles.metaItem, { color: theme.mutedText }]}>
            {item.teamCount} team{item.teamCount !== 1 ? 's' : ''}
          </Text>
          {item.startAt && (
            <Text style={[styles.metaItem, { color: theme.mutedText }]}>
              {formatDate(item.startAt)}
            </Text>
          )}
        </View>
      </Pressable>
      {item.status === 'Draft' && (
        <View style={styles.cardActions}>
          <Pressable
            style={[
              styles.openRegBtn,
              { backgroundColor: item.startAt ? theme.colors.primary : neutral.greyFill },
              isOpeningReg && { opacity: 0.6 },
            ]}
            onPress={() => onOpenRegistration(item)}
            disabled={isOpeningReg}
            accessibilityRole="button"
            accessibilityLabel="Open registration for this event"
          >
            {isOpeningReg
              ? <ActivityIndicator color={item.startAt ? theme.buttonLabel : '#fff'} size="small" />
              : (
                <Text style={[styles.openRegBtnText, { color: item.startAt ? theme.buttonLabel : '#fff' }]}>
                  {item.startAt ? 'Open Registration' : 'Set Start Date to Open Registration'}
                </Text>
              )}
          </Pressable>
        </View>
      )}
    </View>
  );
});

export default function EventsScreen() {
  const theme  = useTheme();
  const router = useRouter();
  const queryClient = useQueryClient();

  const eventList = useEventList();
  const { items: events, setItems: setEvents, loading, refetch } = eventList;
  const [actionError, setError] = useState<string | null>(null);
  const error = actionError
    ?? (eventList.error ? (eventList.error.message || 'Failed to load events.') : null);
  const [showCreate, setShowCreate] = useState(false);
  // Creating events is OrgAdmin-only on the API; staff got a form that ended in an error.
  const { user } = useAuth();
  const canCreate = user?.role === 'OrgAdmin';
  const [openingReg, setOpeningReg] = useState<string | null>(null); // eventId being advanced

  // The Super Admin building a requested event arrives with ?setup=<request id>
  // (Setup requests → Start): the create form opens filled in from the request.
  const { setup } = useLocalSearchParams<{ setup?: string }>();
  const [setupInitial, setSetupInitial] = useState<EventInitial | null>(null);
  useEffect(() => {
    if (!setup) return;
    let cancelled = false;
    setupRequestsApi.get(setup)
      .then(r => {
        const p = eventPrefill(r);
        if (cancelled || !p) return;
        setSetupInitial({ ...p, requestTitle: r.title });
        setShowCreate(true);
      })
      .catch(e => { if (!cancelled) setError(friendlyApiError(e)); });
    return () => { cancelled = true; };
  }, [setup]);

  function closeCreate() {
    setShowCreate(false);
    if (setupInitial) { setSetupInitial(null); router.setParams({ setup: undefined } as never); }
  }

  const load = useCallback(() => {
    setError(null);
    refetch();
  }, [refetch]);

  function handleCreated(event: EventSummary) {
    setShowCreate(false);
    setSetupInitial(null);
    setEvents(prev => [event as EventSummary, ...prev]);
    router.push(`/(app)/events/${event.id}` as any);
  }

  const handleOpenRegistration = useCallback(async (item: EventSummary) => {
    if (!item.startAt) {
      // No start date — send them to the Overview tab to set one first
      router.push(`/(app)/events/${item.id}` as any);
      return;
    }
    setOpeningReg(item.id);
    try {
      const updated = await eventsApi.update(item.id, { status: 'Registration' });
      setEvents(prev => prev.map(e => e.id === item.id ? { ...e, status: updated.status } : e));
      queryClient.invalidateQueries({ queryKey: eventKeys.all(item.id) });
    } catch (e: any) {
      setError(e.message ?? 'Failed to open registration.');
    } finally {
      setOpeningReg(null);
    }
  }, [router, setEvents, queryClient]);

  const handleOpenEvent = useCallback((eventId: string) => {
    router.push(`/(app)/events/${eventId}` as any);
  }, [router]);

  const renderRow = useCallback(({ item }: { item: EventSummary }) => (
    <EventRow
      item={item}
      isOpeningReg={openingReg === item.id}
      onOpenEvent={handleOpenEvent}
      onOpenRegistration={handleOpenRegistration}
    />
  ), [openingReg, handleOpenEvent, handleOpenRegistration]);

  return (
    <View style={styles.page}>
      {/* Header */}
      <View style={styles.header}>
        <Heading level={1} style={[styles.title, { color: theme.colors.primary }]}>Events</Heading>
        {canCreate && (
          <PrimaryButton
            label="+ New Event"
            size="sm"
            onPress={() => setShowCreate(true)}
            accessibilityLabel="Create new event"
          />
        )}
      </View>

      <SetupServiceBar kind="Event" />

      <AsyncSection
        loading={loading}
        error={error}
        empty={events.length === 0
          ? (canCreate ? 'No events yet. Create your first event to get started.' : 'No events yet. Events your organization creates appear here.')
          : null}
        onRetry={load}
      >
        <FlatList
          data={events}
          keyExtractor={e => e.id}
          contentContainerStyle={styles.list}
          renderItem={renderRow}
        />
      </AsyncSection>

      <CreateEventModal
        visible={showCreate}
        onClose={closeCreate}
        onCreated={handleCreated}
        initial={setupInitial}
      />
    </View>
  );
}

// ── Create Event Modal ────────────────────────────────────────────────────────

/** Values a create form opens with beyond the defaults: a GFP setup request's. */
interface EventInitial {
  name: string; format?: string; startDate?: string; entryFeeCents?: number;
  /** Shown above the form so the Super Admin knows what they're building. */
  requestTitle: string;
}

interface CreateEventModalProps {
  visible:   boolean;
  onClose:   () => void;
  onCreated: (event: EventSummary) => void;
  initial?:  EventInitial | null;
}

interface FieldErrors {
  name?:      string;
  startDate?: string;
  startTime?: string;
  entryFee?:  string;
}

// "$150" / "150.50" → cents; blank means free (0). null = invalid input.
function parseEntryFeeCents(input: string): number | null {
  const raw = input.replace(/[$,\s]/g, '');
  if (raw === '') return 0;
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return null;
  return Math.round(parseFloat(raw) * 100);
}

// Start date/time errors keyed for FieldErrors; both keys always present so a
// spread clears whichever field is now valid. The API rejects a start that
// isn't in the future, so check the full moment, not just the date.
function startErrors(date: string, time: string): Pick<FieldErrors, 'startDate' | 'startTime'> {
  const e = validatePickerDateTime(date, time, { label: 'Start', future: true });
  return { startDate: e.date, startTime: e.time };
}

function CreateEventModal({ visible, onClose, onCreated, initial }: CreateEventModalProps) {
  const theme = useTheme();
  const c     = useClasses();

  const [name,        setName]        = useState('');
  const [format,      setFormat]      = useState<string>('Scramble');
  const [startType,   setStartType]   = useState<string>('Shotgun');
  const [holes,       setHoles]       = useState<9 | 18>(18);
  const [startDate,   setStartDate]   = useState('');   // YYYY-MM-DD
  const [startTime,   setStartTime]   = useState('');   // HH:mm, 24-hour
  const [entryFee,   setEntryFee]    = useState('');   // dollars; blank = free
  const [loading,     setLoading]     = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [touched,     setTouched]     = useState<Record<string, boolean>>({});

  // The form opens with the Super Admin's defaults for new events (or the
  // built-in ones until they load, or if they can't). Their other options —
  // scoring cap, free agents, team limit… — are applied by the API on create.
  const defaultsQuery = usePlatformDefaults(visible);
  const eventDefaults = (defaultsQuery.data ?? BUILT_IN_DEFAULTS).event;
  const defaultFeeCents = eventDefaults.config.entryFeeCents ?? 0;

  function applyDefaults(d: PlatformDefaults['event']) {
    setFormat(d.format);
    setStartType(d.startType);
    setHoles(d.holes === 9 ? 9 : 18);
    const fee = d.config.entryFeeCents ?? 0;
    setEntryFee(fee > 0 ? centsToDollarsInput(fee) : '');
  }

  // On open, and again if the defaults arrive after it opened.
  const loadedDefaults = defaultsQuery.data;
  useEffect(() => {
    if (!visible) return;
    applyDefaults((loadedDefaults ?? BUILT_IN_DEFAULTS).event);
    if (initial) {
      setName(initial.name);
      if (initial.format && (FORMAT_OPTIONS as readonly string[]).includes(initial.format)) setFormat(initial.format);
      if (initial.startDate) setStartDate(initial.startDate);
      if (initial.entryFeeCents != null) setEntryFee(initial.entryFeeCents > 0 ? centsToDollarsInput(initial.entryFeeCents) : '');
    }
  }, [visible, loadedDefaults, initial]);

  function reset() {
    setName(''); applyDefaults(eventDefaults);
    setStartDate(''); setStartTime('');
    setSubmitError(null); setFieldErrors({}); setTouched({});
  }

  function handleClose() { reset(); onClose(); }

  function touch(field: string) {
    setTouched(prev => ({ ...prev, [field]: true }));
  }

  // Validate all fields and return true if the form is submittable
  function validate(): FieldErrors {
    const errs: FieldErrors = {};
    if (!name.trim()) {
      errs.name = 'Event name is required.';
    } else if (name.trim().length < 3) {
      errs.name = 'Name must be at least 3 characters.';
    } else if (name.trim().length > 200) {
      errs.name = 'Name cannot exceed 200 characters.';
    }
    const start = startErrors(startDate, startTime);
    if (start.startDate) errs.startDate = start.startDate;
    if (start.startTime) errs.startTime = start.startTime;
    if (parseEntryFeeCents(entryFee) == null) {
      errs.entryFee = 'Enter a dollar amount like 150 or 150.50 (leave blank for free).';
    }
    return errs;
  }

  async function handleSubmit() {
    // Mark all fields as touched so errors show
    setTouched({ name: true, startDate: true, startTime: true, entryFee: true });
    const errs = validate();
    setFieldErrors(errs);
    if (Object.keys(errs).length > 0) return;

    setSubmitError(null);
    setLoading(true);
    try {
      const startAt = pickerValuesToIso(startDate, startTime);
      const feeCents = parseEntryFeeCents(entryFee) ?? 0;
      const payload: CreateEventPayload = {
        name: name.trim(),
        format,
        startType,
        holes,
        ...(startAt ? { startAt } : {}),
        // A blank fee is sent as 0 when the defaults carry one, or the API
        // would lay the default fee back under the organizer's "free".
        ...(feeCents > 0 || defaultFeeCents > 0 ? { config: { entryFeeCents: feeCents } } : {}),
      };
      const created = await eventsApi.create(payload);
      reset();
      onCreated(created as unknown as EventSummary);
    } catch (e) {
      setSubmitError(friendlyApiError(e));
    } finally {
      setLoading(false);
    }
  }

  const nameCharCount = name.length;
  const showNameError  = touched.name      && !!fieldErrors.name;
  const showDateError  = touched.startDate && !!fieldErrors.startDate;
  const showTimeError  = touched.startTime && !!fieldErrors.startTime;
  const showFeeError   = touched.entryFee  && !!fieldErrors.entryFee;

  return (
    <FormModal
      visible={visible}
      title="New Event"
      onClose={handleClose}
      onSubmit={handleSubmit}
      submitLabel="Create Event"
      loading={loading}
    >
      {initial && (
        <Text style={[styles.setupNote, { color: theme.colors.primary, borderColor: theme.colors.accent }]}>
          Setting up “{initial.requestTitle}” from a GFP setup request. Check the details against the request before creating it.
        </Text>
      )}
      <Text style={[styles.requiredNote, { color: theme.mutedText }]}>
        <Text style={[styles.requiredStar, { color: theme.statusText.danger }]}>*</Text> Required fields
      </Text>

      {submitError && (
              <View style={styles.submitErrorBox}>
                <Text style={[styles.submitErrorIcon, { color: theme.statusText.danger }]}>⚠</Text>
                <Text style={[styles.submitErrorText, { color: theme.statusText.danger }]}>{submitError}</Text>
              </View>
            )}

            {/* ── Event Name ── */}
            <View style={styles.fieldRow}>
              <Text style={[styles.fieldLabel, { color: theme.colors.primary }]}>
                Event Name <Text style={[styles.requiredStar, { color: theme.statusText.danger }]}>*</Text>
              </Text>
              <Text style={[styles.charCount, { color: theme.mutedText }, nameCharCount > 180 && { color: theme.statusText.warning }]}>
                {nameCharCount}/200
              </Text>
            </View>
            <TextInput
              style={[c.input, showNameError && c.inputError]}
              value={name}
              onChangeText={v => {
                setName(v);
                if (touched.name) setFieldErrors(prev => ({ ...prev, name: undefined }));
              }}
              onBlur={() => {
                touch('name');
                setFieldErrors(prev => ({ ...prev, name: validate().name }));
              }}
              placeholder="e.g. Spring Charity Classic"
              placeholderTextColor={neutral.placeholder}
              editable={!loading}
              maxLength={200}
              accessibilityLabel="Event name"
            />
            {showNameError && (
              <Text style={[styles.fieldError, { color: theme.statusText.danger }]}>{fieldErrors.name}</Text>
            )}

            {/* ── Format ── */}
            <Text style={[styles.fieldLabel, { color: theme.colors.primary }]}>
              Format <Text style={[styles.requiredStar, { color: theme.statusText.danger }]}>*</Text>
            </Text>
            <View style={styles.optionGrid}>
              {FORMAT_OPTIONS.map(f => {
                const active = format === f;
                return (
                  <Pressable
                    key={f}
                    style={[
                      styles.optionCard,
                      active && { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary },
                    ]}
                    onPress={() => setFormat(f)}
                    accessibilityRole="radio"
                    aria-checked={active}
                    accessibilityLabel={FORMAT_LABELS[f]}
                  >
                    <Text accessibilityRole="text" style={[styles.optionCardTitle, active && { color: '#fff' }]}>
                      {FORMAT_LABELS[f]}
                    </Text>
                    <Text style={[styles.optionCardHint, { color: theme.mutedText }, active && { color: 'rgba(255,255,255,0.85)' }]}>
                      {FORMAT_HINTS[f]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {/* ── Start Type ── */}
            <Text style={[styles.fieldLabel, { color: theme.colors.primary }]}>
              Start Type <Text style={[styles.requiredStar, { color: theme.statusText.danger }]}>*</Text>
            </Text>
            <View style={styles.optionRow}>
              {START_OPTIONS.map(s => {
                const active = startType === s;
                return (
                  <Pressable
                    key={s}
                    style={[
                      styles.optionCard,
                      styles.optionCardHalf,
                      active && { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary },
                    ]}
                    onPress={() => setStartType(s)}
                    accessibilityRole="radio"
                    aria-checked={active}
                    accessibilityLabel={START_LABELS[s]}
                  >
                    <Text accessibilityRole="text" style={[styles.optionCardTitle, active && { color: '#fff' }]}>
                      {START_LABELS[s]}
                    </Text>
                    <Text style={[styles.optionCardHint, { color: theme.mutedText }, active && { color: 'rgba(255,255,255,0.85)' }]}>
                      {START_HINTS[s]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {/* ── Holes ── */}
            <Text style={[styles.fieldLabel, { color: theme.colors.primary }]}>
              Holes <Text style={[styles.requiredStar, { color: theme.statusText.danger }]}>*</Text>
            </Text>
            <View style={styles.pillRow}>
              {HOLES_OPTIONS.map(h => (
                <Pressable
                  key={h}
                  style={[styles.pill, holes === h && { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary }]}
                  onPress={() => setHoles(h)}
                  accessibilityRole="radio"
                  aria-checked={holes === h}
                >
                  <Text style={[styles.pillText, holes === h && { color: '#fff' }]}>
                    {h} holes
                  </Text>
                </Pressable>
              ))}
            </View>

            {/* ── Entry Fee ── */}
            <Text style={[styles.fieldLabel, { color: theme.colors.primary }]}>
              Entry Fee per Golfer ($){' '}
              <Text style={[styles.optionalTag, { color: theme.mutedText }]}>(optional)</Text>
            </Text>
            <Text style={c.fieldHint}>
              Shown on the public event page and email ads; each golfer pays at registration.
            </Text>
            <MoneyInput
              style={[c.input, showFeeError && c.inputError]}
              value={entryFee}
              onChangeText={v => {
                setEntryFee(v);
                if (touched.entryFee) setFieldErrors(prev => ({ ...prev, entryFee: undefined }));
              }}
              onBlur={() => {
                touch('entryFee');
                setFieldErrors(prev => ({ ...prev, entryFee: validate().entryFee }));
              }}
              placeholder="Leave blank for a free event"
              placeholderTextColor={neutral.placeholder}
              editable={!loading}
              accessibilityLabel="Entry fee per golfer in dollars"
            />
            {showFeeError && (
              <Text style={[styles.fieldError, { color: theme.statusText.danger }]}>{fieldErrors.entryFee}</Text>
            )}

            {/* ── Start Date & Time ── */}
            <Text style={[styles.fieldLabel, { color: theme.colors.primary }]}>
              Start Date & Time{' '}
              <Text style={[styles.optionalTag, { color: theme.mutedText }]}>(optional)</Text>
            </Text>
            <Text style={c.fieldHint}>
              Can be set now or updated later from event settings.
            </Text>

            <DateTimePairField
              label="Start"
              date={startDate}
              time={startTime}
              onChange={({ date, time }) => {
                setStartDate(date); setStartTime(time);
                setTouched(prev => ({ ...prev, startDate: true, startTime: true }));
                setFieldErrors(prev => ({ ...prev, ...startErrors(date, time) }));
              }}
              errors={{
                date: showDateError ? fieldErrors.startDate : undefined,
                time: showTimeError ? fieldErrors.startTime : undefined,
              }}
              min={toPickerDate(new Date())}
              disabled={loading}
              clearable
            />

    </FormModal>
  );
}

// ── Styles ────────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  setupNote: { borderWidth: 1, borderRadius: radius.md, padding: spacing[3], marginBottom: spacing[3], fontSize: fontSize.sm, fontWeight: '600' },
  page: {
    flex: 1,
    padding: spacing[8],
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing[5],
  },
  title: {
    fontSize: fontSize.display,
    fontWeight: '800',
  },
  list: {
    gap: spacing[3],
  },
  card: {
    borderWidth: 1,
    borderRadius: radius.lg,
    padding: spacing[4],
    boxShadow: '0px 2px 6px rgba(0, 0, 0, 0.05)',
  },
  cardTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing[2],
  },
  cardName: {
    fontSize: fontSize.xl,
    fontWeight: '700',
    flex: 1,
    marginRight: spacing[3],
  },
  cardMeta: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing[3],
  },
  cardActions: {
    marginTop: spacing[3],
    borderTopWidth: 1,
    borderTopColor: '#f0f0f0',
    paddingTop: spacing[3],
  },
  openRegBtn: {
    borderRadius: radius.md,
    paddingVertical: spacing[3],
    paddingHorizontal: spacing[4],
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 40,
  },
  openRegBtnText: {
    color: '#fff',
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  metaItem: {
    fontSize: fontSize.sm,
    fontWeight: '500',
    textTransform: 'capitalize',
  },
  requiredNote: {
    fontSize: fontSize.xs,
    marginBottom: spacing[4],
  },
  requiredStar: {
    fontWeight: '700',
  },
  submitErrorBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    backgroundColor: status.dangerBg,
    borderRadius: radius.md,
    padding: spacing[3],
    marginBottom: spacing[4],
    borderLeftWidth: 3,
    borderLeftColor: status.danger,
    gap: spacing[2],
  },
  submitErrorIcon: {
    fontSize: fontSize.md,
    marginTop: 1,
  },
  submitErrorText: {
    fontSize: fontSize.md,
    flex: 1,
    lineHeight: 20,
  },
  fieldRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-end',
    marginTop: spacing[4],
    marginBottom: spacing[2],
  },
  fieldLabel: {
    fontSize: fontSize.sm,
    fontWeight: '600',
    marginBottom: spacing[2],
    marginTop: spacing[4],
  },
  charCount: {
    fontSize: fontSize.xxs,
  },
  fieldError: {
    fontSize: fontSize.xs,
    marginTop: spacing[1],
    marginLeft: spacing[0.5],
  },
  optionGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing[2],
    marginBottom: spacing[1],
  },
  optionRow: {
    flexDirection: 'row',
    gap: spacing[2],
    marginBottom: spacing[1],
  },
  optionCard: {
    flex: 1,
    minWidth: '44%',
    borderWidth: 1.5,
    borderColor: '#ddd',
    borderRadius: radius.lg,
    padding: spacing[3],
    backgroundColor: neutral.inputBg,
  },
  optionCardHalf: {
    minWidth: 0,
  },
  optionCardTitle: {
    fontSize: fontSize.sm,
    fontWeight: '700',
    color: '#333',
    marginBottom: spacing[0.5],
  },
  optionCardHint: {
    fontSize: fontSize.xxs,
    lineHeight: 15,
  },
  pillRow: {
    flexDirection: 'row',
    marginBottom: spacing[1],
    gap: spacing[2],
  },
  pill: {
    paddingHorizontal: spacing[5],
    paddingVertical: spacing[2],
    borderRadius: radius.xxl,
    borderWidth: 1.5,
    borderColor: '#ccc',
    backgroundColor: neutral.inputBg,
  },
  pillText: {
    fontSize: fontSize.sm,
    fontWeight: '600',
    color: '#444',
  },
  optionalTag: {
    fontSize: fontSize.xs,
    fontWeight: '400',
  },
});
