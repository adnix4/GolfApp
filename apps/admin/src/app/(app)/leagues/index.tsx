import React, { useState, useCallback, useEffect } from 'react';
import {
  View, Text, FlatList, Pressable, TextInput, StyleSheet,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useTheme, useClasses, AsyncSection, FormModal, PrimaryButton, MoneyInput, Heading } from '@gfp/ui';
import { checkNumber, dollarsToCents, centsToDollarsInput, NUMBER_LIMITS } from '@gfp/shared-types';
import { useQueryClient } from '@tanstack/react-query';
import { leagueApi, BUILT_IN_DEFAULTS, type PlatformDefaults } from '@/lib/api';
import { leagueKeys, useLeagueList, usePlatformDefaults } from '@/lib/queries';
import { useResponsive } from '@/lib/responsive';
import { fontSize, radius, spacing, neutral } from '@gfp/theme';

const FORMATS    = ['Stableford', 'Stroke', 'Match'];
const HC_SYSTEMS = ['Club', 'USGA'];

export default function LeaguesScreen() {
  const theme      = useTheme();
  const c          = useClasses();
  const router     = useRouter();
  const { isMobile } = useResponsive();

  const queryClient = useQueryClient();
  const leagueList  = useLeagueList();
  const leagues     = leagueList.data ?? [];
  const loading     = leagueList.isPending;
  const [actionError, setError]     = useState<string | null>(null);
  const error = actionError
    ?? (leagueList.error ? (leagueList.error.message || 'Failed to load leagues.') : null);
  const [showCreate, setShowCreate] = useState(false);

  const [name, setName]         = useState('');
  const [format, setFormat]     = useState('Stableford');
  const [hcSystem, setHcSystem] = useState('Club');
  const [hcCap, setHcCap]       = useState('36');
  const [dues, setDues]         = useState('');
  const [flights, setFlights]   = useState('1');
  const [saving, setSaving]     = useState(false);
  // Shown inside the form: the screen-level error sits behind the modal.
  const [formError, setFormError] = useState<string | null>(null);

  // The form opens with the Super Admin's defaults for new leagues (or the
  // built-in ones until they load, or if they can't).
  const defaultsQuery = usePlatformDefaults(showCreate);
  const loadedDefaults = defaultsQuery.data;
  function applyDefaults(d: PlatformDefaults['league']) {
    setFormat(d.format); setHcSystem(d.handicapSystem);
    setHcCap(String(d.handicapCap)); setFlights(String(d.maxFlights));
    setDues(d.duesCents > 0 ? centsToDollarsInput(d.duesCents) : '');
  }
  useEffect(() => {
    if (showCreate) applyDefaults((loadedDefaults ?? BUILT_IN_DEFAULTS).league);
  }, [showCreate, loadedDefaults]);

  const { refetch } = leagueList;
  const load = useCallback(() => {
    setError(null);
    refetch();
  }, [refetch]);

  async function handleCreate() {
    if (!name.trim()) { setFormError('League name is required.'); return; }
    // Used to be parseFloat(hcCap) || 36: "abc" became 36 and 99 went to the API unchecked.
    const cap = checkNumber(hcCap, { label: 'Handicap cap', ...NUMBER_LIMITS.handicapIndex, required: true });
    if (cap.error) { setFormError(cap.error); return; }
    const flightCount = checkNumber(flights, { label: 'Flights', ...NUMBER_LIMITS.leagueFlights, integer: true, required: true });
    if (flightCount.error) { setFormError(flightCount.error); return; }
    setFormError(null);
    setSaving(true);
    try {
      await leagueApi.create({
        name: name.trim(),
        format,
        handicapSystem: hcSystem,
        handicapCap: cap.value!,
        maxFlights: flightCount.value!,
        duesCents: dollarsToCents(dues),
      });
      setShowCreate(false);
      setFormError(null);
      setName('');
      await queryClient.invalidateQueries({ queryKey: leagueKeys.all });
    } catch (e: unknown) {
      setFormError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.surface }]}>
      {/* Header */}
      <View style={[styles.header, { borderBottomColor: theme.colors.accent }]}>
        <Heading level={1} style={[styles.title, { color: theme.colors.primary }]}>Leagues</Heading>
        <PrimaryButton
          label="+ New League"
          size="sm"
          onPress={() => setShowCreate(true)}
        />
      </View>

      <AsyncSection
        loading={loading}
        error={error}
        empty={leagues.length === 0 ? 'No leagues yet. Create one to get started.' : null}
        onRetry={load}
      >
        <FlatList
          data={leagues}
          keyExtractor={l => l.id}
          numColumns={!isMobile ? 3 : 1}
          contentContainerStyle={styles.list}
          key={!isMobile ? 'wide' : 'narrow'}
          renderItem={({ item }) => (
            <Pressable accessibilityRole="button"
              style={[styles.card, {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.accent,
                flex: !isMobile ? 1 : undefined,
                margin: spacing[2],
              }]}
              onPress={() => router.push(`/(app)/leagues/${item.id}` as never)}
            >
              <Heading level={2} style={[styles.cardTitle, { color: theme.colors.primary }]}>{item.name}</Heading>
              <View style={styles.cardRow}>
                <Text style={[styles.chip, { backgroundColor: theme.colors.accent + '33', color: theme.colors.primary }]}>
                  {item.format}
                </Text>
                <Text style={[styles.chip, { backgroundColor: theme.colors.primary + '11', color: theme.colors.primary }]}>
                  {item.handicapSystem}
                </Text>
              </View>
              <Text style={[styles.cardMeta, { color: theme.mutedText }]}>
                {item.seasonCount} season{item.seasonCount !== 1 ? 's' : ''}
                {item.duesCents > 0 ? `  ·  $${(item.duesCents / 100).toFixed(0)} dues` : ''}
              </Text>
            </Pressable>
          )}
        />
      </AsyncSection>

      <FormModal
        visible={showCreate}
        title="New League"
        onClose={() => { setShowCreate(false); setFormError(null); }}
        onSubmit={handleCreate}
        submitLabel="Create"
        loading={saving}
      >
            <Text style={c.fieldLabel}>League Name</Text>
            <TextInput
              accessibilityLabel="League Name"
              style={c.input}
              value={name} onChangeText={setName} placeholder="Tuesday Night League"
              placeholderTextColor={neutral.placeholder}
            />

            <Text style={c.fieldLabel}>Format</Text>
            <View accessibilityRole="radiogroup" style={styles.segRow}>
              {FORMATS.map(f => (
                <Pressable accessibilityRole="radio" aria-checked={format === f}
                  key={f}
                  style={[styles.seg, { borderColor: theme.colors.accent }, format === f && { backgroundColor: theme.colors.primary }]}
                  onPress={() => setFormat(f)}
                >
                  <Text style={{ color: format === f ? theme.colors.surface : theme.colors.primary, fontSize: fontSize.xs }}>
                    {f}
                  </Text>
                </Pressable>
              ))}
            </View>

            <Text style={c.fieldLabel}>Handicap System</Text>
            <View accessibilityRole="radiogroup" style={styles.segRow}>
              {HC_SYSTEMS.map(h => (
                <Pressable accessibilityRole="radio" aria-checked={hcSystem === h}
                  key={h}
                  style={[styles.seg, { borderColor: theme.colors.accent }, hcSystem === h && { backgroundColor: theme.colors.primary }]}
                  onPress={() => setHcSystem(h)}
                >
                  <Text style={{ color: hcSystem === h ? theme.colors.surface : theme.colors.primary, fontSize: fontSize.xs }}>
                    {h}
                  </Text>
                </Pressable>
              ))}
            </View>

            <View style={styles.row}>
              <View style={styles.half}>
                <Text style={c.fieldLabel}>HC Cap</Text>
                <TextInput
                  accessibilityLabel="Handicap cap"
                  style={c.input}
                  value={hcCap} onChangeText={setHcCap} keyboardType="numeric"
                  placeholderTextColor={neutral.placeholder}
                />
              </View>
              <View style={styles.half}>
                <Text style={c.fieldLabel}>Flights</Text>
                <TextInput
                  accessibilityLabel="Flights"
                  style={c.input}
                  value={flights} onChangeText={setFlights} keyboardType="number-pad"
                  placeholderTextColor={neutral.placeholder}
                />
              </View>
            </View>

            <View style={styles.row}>
              <View style={styles.half}>
                <Text style={c.fieldLabel}>Dues ($)</Text>
                <MoneyInput accessibilityLabel="Dues, dollars"
                  style={c.input}
                  value={dues} onChangeText={setDues} placeholder="$0.00"
                  placeholderTextColor={neutral.placeholder}
                />
              </View>
            </View>

            {!!formError && (
              <Text accessibilityRole="alert" style={[styles.formError, { color: theme.statusText.danger }]}>{formError}</Text>
            )}
      </FormModal>
    </View>
  );
}

const styles = StyleSheet.create({
  root:         { flex: 1 },
  formError:    { fontSize: fontSize.xs, marginTop: spacing[3] },
  header:       { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: spacing[5], borderBottomWidth: 1 },
  title:        { fontSize: fontSize.title, fontWeight: '700' },
  list:         { padding: spacing[3] },
  card:         { borderRadius: radius.lg, padding: spacing[4], borderWidth: 1, marginBottom: spacing[2] },
  cardTitle:    { fontSize: fontSize.xl, fontWeight: '600', marginBottom: spacing[2] },
  cardRow:      { flexDirection: 'row', gap: spacing[2], marginBottom: spacing[2] },
  chip:         { fontSize: fontSize.xxs, fontWeight: '600', paddingHorizontal: spacing[2], paddingVertical: spacing[1], borderRadius: radius.lg },
  cardMeta:     { fontSize: fontSize.xs },
  segRow:       { flexDirection: 'row', gap: spacing[2], marginTop: spacing[1] },
  seg:          { flex: 1, paddingVertical: spacing[2], borderRadius: radius.md, borderWidth: 1, alignItems: 'center' },
  row:          { flexDirection: 'row', gap: spacing[2] },
  half:         { flex: 1 },
});
