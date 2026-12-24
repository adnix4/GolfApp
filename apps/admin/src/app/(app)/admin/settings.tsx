import { useEffect, useState } from 'react';
import { View, Text, TextInput, Pressable, ScrollView, Switch, StyleSheet } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import { useTheme, useClasses, Heading, Button, AsyncSection, MoneyInput } from '@gfp/ui';
import {
  FORMAT_OPTIONS, FORMAT_LABELS, START_OPTIONS, START_LABELS, HOLES_OPTIONS,
  MAX_HOLE_SCORE_OPTIONS, MAX_HOLE_SCORE_LABELS, BEST_BALL_RULE_OPTIONS, BEST_BALL_RULE_LABELS,
  useTimedMessage,
} from '@gfp/shared-types';
import { fontSize, neutral, radius, spacing } from '@gfp/theme';
import { useResponsive } from '@/lib/responsive';
import { superAdminApi } from '@/lib/api';
import { toForm, fromForm, toOfferForm, fromOfferForm, type FormState, type OfferForm } from '@/lib/defaultsForm';
import { defaultsKeys, setupKeys, superAdminKeys, useSetupServiceSettings, useSuperAdminDefaults } from '@/lib/queries';
import { SaveStatus } from '@/components/SaveStatus';
import { friendlyApiError } from '@/lib/errors';

const LEAGUE_FORMATS = ['Stableford', 'Stroke', 'Match'];
const LEAGUE_FORMAT_LABELS: Record<string, string> = { Stableford: 'Stableford', Stroke: 'Stroke Play', Match: 'Match Play' };
const HC_SYSTEMS     = ['Club', 'USGA'];

/**
 * Super Admin → Settings: what every new event and league starts with. The
 * organizer's create forms open with these and can change any of them; the
 * event options the form doesn't ask about are applied when it's created.
 */
export default function SuperAdminSettingsScreen() {
  const theme = useTheme();
  const c     = useClasses();
  const { pagePadding } = useResponsive();
  const queryClient = useQueryClient();
  const query = useSuperAdminDefaults();

  const [form, setForm]     = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError]   = useState<string | null>(null);
  const saved = useTimedMessage<string>();

  useEffect(() => { if (query.data && !form) setForm(toForm(query.data)); }, [query.data, form]);

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm(prev => prev && { ...prev, [key]: value });
  }

  async function save() {
    if (!form) return;
    const { defaults, error: problem } = fromForm(form);
    if (!defaults) { setError(problem ?? 'Check the highlighted values.'); return; }
    setError(null); setSaving(true);
    try {
      const stored = await superAdminApi.saveDefaults(defaults);
      queryClient.setQueryData(superAdminKeys.defaults, stored);
      await queryClient.invalidateQueries({ queryKey: defaultsKeys.all });
      setForm(toForm(stored));
      saved.show('Defaults saved. New events and leagues will start with them.');
    } catch (e) {
      setError(friendlyApiError(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ScrollView style={c.screen} contentContainerStyle={{ padding: pagePadding, paddingBottom: 60 }}>
      <Heading level={1} style={[styles.pageTitle, { color: theme.colors.primary }]}>Settings</Heading>
      <Text style={[styles.pageSub, { color: theme.mutedText }]}>
        What every new event and league starts with. Organizers can change any of these when they create one;
        events and leagues that already exist are not changed.
      </Text>

      <AsyncSection
        loading={query.isPending}
        error={query.error ? friendlyApiError(query.error) : null}
        onRetry={() => query.refetch()}
      >
        {form && (
          <>
            <View style={[styles.card, { borderColor: theme.colors.accent }]}>
              <Heading level={2} style={[styles.sectionHeading, { color: theme.colors.primary }]}>New events</Heading>

              <Choice label="Format" options={FORMAT_OPTIONS} labels={FORMAT_LABELS} value={form.format} onChange={v => set('format', v)} />
              <Choice label="Start" options={START_OPTIONS} labels={START_LABELS} value={form.startType} onChange={v => set('startType', v)} />
              <Choice label="Holes" options={HOLES_OPTIONS} value={form.holes} onChange={v => set('holes', Number(v))} />

              <View style={styles.row}>
                <View style={styles.half}>
                  <Text style={c.fieldLabel}>Entry fee per golfer</Text>
                  <MoneyInput accessibilityLabel="Entry fee per golfer, dollars" style={c.input}
                    value={form.entryFee} onChangeText={v => set('entryFee', v)}
                    placeholder="Free" placeholderTextColor={neutral.placeholder} />
                </View>
                <View style={styles.half}>
                  <Text style={c.fieldLabel}>Team limit</Text>
                  <TextInput accessibilityLabel="Team limit" style={c.input} keyboardType="number-pad"
                    value={form.maxTeams} onChangeText={v => set('maxTeams', v)}
                    placeholder="No limit" placeholderTextColor={neutral.placeholder} />
                </View>
              </View>

              <Text style={c.fieldLabel}>Minutes between tee times</Text>
              <TextInput accessibilityLabel="Minutes between tee times" style={[c.input, styles.narrow]} keyboardType="number-pad"
                value={form.teeInterval} onChangeText={v => set('teeInterval', v)}
                placeholder="Not set" placeholderTextColor={neutral.placeholder} />
              <Text style={[styles.hint, { color: theme.mutedText }]}>Used by tee-time events.</Text>

              <Choice label="Most strokes counted on a hole" options={MAX_HOLE_SCORE_OPTIONS} labels={MAX_HOLE_SCORE_LABELS}
                value={form.maxHoleScore} onChange={v => set('maxHoleScore', v)} />
              <Choice label="Best Ball: balls that count" options={BEST_BALL_RULE_OPTIONS} labels={BEST_BALL_RULE_LABELS}
                value={form.bestBallRule} onChange={v => set('bestBallRule', v)} />
              <Text style={[styles.hint, { color: theme.mutedText }]}>Used by Best Ball events only.</Text>

              <View style={{ marginTop: spacing[4] }}>
                <Toggle label="Allow free agent registration" value={form.freeAgentEnabled} onChange={v => set('freeAgentEnabled', v)}
                  hint="Players can register without a team; the organizer places them before the event." />
                <Toggle label="Allow walk-up registration" value={form.allowWalkUps} onChange={v => set('allowWalkUps', v)}
                  hint="New teams can be added on event day, once the event is Active." />
                <Toggle label="Offline event mode" value={form.offlineMode} onChange={v => set('offlineMode', v)}
                  hint="Slower phone syncing for venues with poor signal; no live leaderboard on phones." />
              </View>
            </View>

            <View style={[styles.card, { borderColor: theme.colors.accent }]}>
              <Heading level={2} style={[styles.sectionHeading, { color: theme.colors.primary }]}>New leagues</Heading>

              <Choice label="Format" options={LEAGUE_FORMATS} labels={LEAGUE_FORMAT_LABELS} value={form.leagueFormat} onChange={v => set('leagueFormat', v)} />
              <Choice label="Handicap system" options={HC_SYSTEMS} value={form.handicapSystem} onChange={v => set('handicapSystem', v)} />

              <View style={styles.row}>
                <View style={styles.half}>
                  <Text style={c.fieldLabel}>Handicap cap</Text>
                  <TextInput accessibilityLabel="Handicap cap" style={c.input} keyboardType="decimal-pad"
                    value={form.handicapCap} onChangeText={v => set('handicapCap', v)} />
                </View>
                <View style={styles.half}>
                  <Text style={c.fieldLabel}>Flights</Text>
                  <TextInput accessibilityLabel="Flights" style={c.input} keyboardType="number-pad"
                    value={form.maxFlights} onChangeText={v => set('maxFlights', v)} />
                </View>
              </View>

              <Text style={c.fieldLabel}>Dues</Text>
              <MoneyInput accessibilityLabel="Dues, dollars" style={[c.input, styles.narrow]}
                value={form.dues} onChangeText={v => set('dues', v)}
                placeholder="None" placeholderTextColor={neutral.placeholder} />
            </View>

            <SaveStatus saved={saved.message} error={error} />
            <Button label="Save defaults" onPress={save} loading={saving} style={styles.saveBtn} />
          </>
        )}
      </AsyncSection>

      <SetupServiceSection />
    </ScrollView>
  );
}

/**
 * The paid "Have GFP set this up" offer: on/off, price and what's included,
 * for events and for leagues. Organizers see only an offer that's on.
 */
function SetupServiceSection() {
  const theme = useTheme();
  const c     = useClasses();
  const queryClient = useQueryClient();
  const query = useSetupServiceSettings();
  const [form, setForm]     = useState<OfferForm | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError]   = useState<string | null>(null);
  const saved = useTimedMessage<string>();

  useEffect(() => { if (query.data && !form) setForm(toOfferForm(query.data)); }, [query.data, form]);

  async function save() {
    if (!form) return;
    const { settings, error: problem } = fromOfferForm(form);
    if (!settings) { setError(problem ?? 'Check the prices.'); return; }
    setError(null); setSaving(true);
    try {
      const stored = await superAdminApi.saveSetupService(settings);
      queryClient.setQueryData(superAdminKeys.setupService, stored);
      await queryClient.invalidateQueries({ queryKey: setupKeys.offer });
      setForm(toOfferForm(stored));
      saved.show('Setup service saved.');
    } catch (e) {
      setError(friendlyApiError(e));
    } finally {
      setSaving(false);
    }
  }

  const offer = (which: 'event' | 'league', title: string) => form && (
    <View style={styles.offerBlock}>
      <Toggle label={`Offer ${title.toLowerCase()} setup`} value={form[which].enabled}
        onChange={v => setForm({ ...form, [which]: { ...form[which], enabled: v } })}
        hint={`Organizers see “Have GFP set up your ${which}” on their ${which === 'event' ? 'Events' : 'Leagues'} page.`} />
      <Text style={c.fieldLabel}>{title} setup price</Text>
      <MoneyInput accessibilityLabel={`${title} setup price, dollars`} style={[c.input, styles.narrow]}
        value={form[which].price} onChangeText={v => setForm({ ...form, [which]: { ...form[which], price: v } })}
        placeholder="$0.00" placeholderTextColor={neutral.placeholder} />
      <Text style={c.fieldLabel}>What's included</Text>
      <TextInput accessibilityLabel={`${title} setup: what's included`} style={[c.input, styles.multi]} multiline maxLength={1000}
        value={form[which].description} onChangeText={v => setForm({ ...form, [which]: { ...form[which], description: v } })}
        placeholder="Shown to the organizer above the request form" placeholderTextColor={neutral.placeholder} />
    </View>
  );

  return (
    <View style={{ marginTop: spacing[6] }}>
      <View style={[styles.card, { borderColor: theme.colors.accent }]}>
        <Heading level={2} style={[styles.sectionHeading, { color: theme.colors.primary }]}>Paid setup service</Heading>
        <Text style={[styles.hint, { color: theme.mutedText }]}>
          Organizers can pay GFP to set up an event or league for them; requests arrive under Setup requests.
          A price change applies to new requests only.
        </Text>
        <AsyncSection loading={query.isPending} error={query.error ? friendlyApiError(query.error) : null} onRetry={() => query.refetch()}>
          {offer('event', 'Event')}
          {offer('league', 'League')}
        </AsyncSection>
      </View>
      <SaveStatus saved={saved.message} error={error} />
      <Button label="Save setup service" onPress={save} loading={saving} style={styles.saveBtn} />
    </View>
  );
}

function Choice({ label, options, labels, value, onChange }: {
  label: string; options: readonly (string | number)[]; labels?: Record<string, string>;
  value: string | number; onChange: (v: string) => void;
}) {
  const theme = useTheme();
  const c     = useClasses();
  return (
    <>
      <Text style={c.fieldLabel}>{label}</Text>
      <View accessibilityRole="radiogroup" accessibilityLabel={label} style={styles.segRow}>
        {options.map(o => {
          const on = o === value;
          return (
            <Pressable key={String(o)} accessibilityRole="radio" aria-checked={on}
              style={[styles.seg, { borderColor: theme.colors.accent }, on && { backgroundColor: theme.colors.primary }]}
              onPress={() => onChange(String(o))}
            >
              <Text style={[styles.segText, { color: on ? theme.buttonLabel : theme.colors.primary }]}>
                {labels?.[String(o)] ?? String(o)}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </>
  );
}

function Toggle({ label, hint, value, onChange }: { label: string; hint: string; value: boolean; onChange: (v: boolean) => void }) {
  const theme = useTheme();
  const c     = useClasses();
  return (
    <View style={styles.toggleRow}>
      <View style={{ flex: 1 }}>
        <Text style={[c.fieldLabel, { marginTop: 0 }]}>{label}</Text>
        <Text style={[styles.hint, { color: theme.mutedText }]}>{hint}</Text>
      </View>
      <Switch accessibilityLabel={label} value={value} onValueChange={onChange} trackColor={{ true: theme.colors.primary }} />
    </View>
  );
}

const styles = StyleSheet.create({
  offerBlock:     { marginTop: spacing[3], paddingTop: spacing[2], borderTopWidth: 1, borderTopColor: '#f0f0f0' },
  multi:          { minHeight: 70, textAlignVertical: 'top' },
  pageTitle:      { fontSize: fontSize.display, fontWeight: '900', marginBottom: spacing[1] },
  pageSub:        { fontSize: fontSize.md, marginBottom: spacing[5] },
  card:           { backgroundColor: '#fff', borderRadius: radius.lg, borderWidth: 1, padding: spacing[4], marginBottom: spacing[4] },
  sectionHeading: { fontSize: fontSize.lg, fontWeight: '800', marginBottom: spacing[1] },
  segRow:         { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2] },
  seg:            { borderWidth: 1, borderRadius: radius.md, paddingVertical: spacing[2], paddingHorizontal: spacing[3] },
  segText:        { fontSize: fontSize.sm, fontWeight: '600' },
  row:            { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[3] },
  half:           { flexGrow: 1, flexShrink: 1, flexBasis: 200 },
  narrow:         { maxWidth: 200 },
  hint:           { fontSize: fontSize.xs, marginTop: spacing[1] },
  toggleRow:      { flexDirection: 'row', alignItems: 'center', gap: spacing[3], paddingVertical: spacing[2] },
  saveBtn:        { alignSelf: 'flex-start', marginTop: spacing[2] },
});
