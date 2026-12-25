import React, { useState } from 'react';
import {
  View, Text, FlatList, Pressable, TextInput,
  ActivityIndicator, StyleSheet,
} from 'react-native';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { useTheme, useClasses, FormModal, Heading } from '@gfp/ui';
import { useQueryClient } from '@tanstack/react-query';
import { leagueApi } from '@/lib/api';
import { leagueKeys, useSeasonList } from '@/lib/queries';
import { useDocumentTitle } from '@/lib/useDocumentTitle';
import { useLeagueName } from './_layout';
import { DateTimeField } from '@/components/DateTimeField';
import { validateDateRange } from '@/lib/dateTime';
import { checkNumber, formatDateOnly, NUMBER_LIMITS } from '@gfp/shared-types';
import { fontSize, radius, spacing, status, neutral } from '@gfp/theme';

export default function LeagueDetailScreen() {
  const theme  = useTheme();
  const c      = useClasses();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();

  const queryClient = useQueryClient();
  const seasonList  = useSeasonList(id ?? '');
  const seasons     = seasonList.data ?? [];
  const loading     = seasonList.isPending;
  // Save errors show inside the New Season form (numErrs.save); this banner is for loading.
  const error = seasonList.error ? (seasonList.error.message || 'Failed to load seasons.') : null;
  const [showCreate, setShowCreate] = useState(false);

  const [sName, setSName]     = useState('');
  const [rounds, setRounds]   = useState('18');
  const [start, setStart]     = useState('');
  const [end, setEnd]         = useState('');   // YYYY-MM-DD, as is start
  const [dateErrs, setDateErrs] = useState<{ start?: string; end?: string }>({});
  const [counted, setCounted] = useState('0');
  const [method, setMethod]   = useState('TotalNet');
  const [saving, setSaving]   = useState(false);
  const [numErrs, setNumErrs] = useState<{ name?: string; rounds?: string; counted?: string; save?: string }>({});

  const leagueName = useLeagueName();
  useDocumentTitle(leagueName ? `${leagueName} - Seasons` : 'GFP Leagues');

  async function handleCreate() {
    if (!id) return;
    const errs = validateDateRange(start, end);
    setDateErrs(errs);
    // Used to be parseInt(rounds) || 18 and parseInt(counted) || 0: bad text was
    // silently swapped for a default, and "-4" or "500" went to the API as-is.
    const total   = checkNumber(rounds,  { label: 'Total rounds', ...NUMBER_LIMITS.seasonRounds, integer: true, required: true });
    const counts  = checkNumber(counted, { label: 'Rounds counted', min: 0, max: total.value ?? NUMBER_LIMITS.seasonRounds.max, integer: true });
    const nErrs = {
      name:    sName.trim() ? undefined : 'Season name is required.',
      rounds:  total.error ?? undefined,
      counted: counts.error && total.value !== null && (counts.value ?? 0) > total.value
        ? "Rounds counted can't be more than the total rounds."
        : counts.error ?? undefined,
    };
    setNumErrs(nErrs);
    if (nErrs.name || nErrs.rounds || nErrs.counted || errs.start || errs.end) return;
    setSaving(true);
    try {
      await leagueApi.createSeason(id, {
        name: sName.trim(),
        totalRounds: total.value!,
        startDate: start,
        endDate: end,
        roundsCounted: counts.value ?? 0,
        standingMethod: method,
      });
      setShowCreate(false);
      resetForm();
      await queryClient.invalidateQueries({ queryKey: leagueKeys.all });
    } catch (e: unknown) {
      setNumErrs({ save: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  function resetForm() {
    setSName(''); setRounds('18'); setStart(''); setEnd(''); setDateErrs({}); setNumErrs({});
    setCounted('0'); setMethod('TotalNet');
  }

  const statusColor = (s: string) => {
    if (s === 'Active')    return '#16a34a';
    if (s === 'Completed') return '#6366f1';
    return theme.mutedText;
  };

  if (loading) return (
    <View style={c.center}>
      <ActivityIndicator size="large" color={theme.colors.primary} />
    </View>
  );

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.surface }]}>
      <View style={[styles.header, { borderBottomColor: theme.colors.accent }]}>
        {/* A bookmarked or reloaded page has no history: go to the league list. */}
        <Pressable accessibilityRole="button" onPress={() => (router.canGoBack() ? router.back() : router.replace('/(app)/leagues'))}>
          <Text style={{ color: theme.actionText, fontSize: fontSize.lg }}>← Back</Text>
        </Pressable>
        <Heading level={1} style={[styles.title, { color: theme.colors.primary }]}>Seasons</Heading>
        <Pressable accessibilityRole="button"
          style={[styles.btn, { backgroundColor: theme.colors.primary }]}
          onPress={() => setShowCreate(true)}
        >
          <Text style={[styles.btnText, { color: theme.colors.surface }]}>+ Season</Text>
        </Pressable>
      </View>

      {error && (
        <View style={styles.errorBanner}>
          <Text style={{ color: theme.statusText.danger }}>{error}</Text>
        </View>
      )}

      {seasons.length === 0 ? (
        <View style={styles.empty}>
          <Text style={[styles.emptyText, { color: theme.mutedText }]}>
            No seasons yet. Create the first one.
          </Text>
        </View>
      ) : (
        <FlatList
          data={seasons}
          keyExtractor={s => s.id}
          contentContainerStyle={styles.list}
          renderItem={({ item }) => (
            <Pressable accessibilityRole="button"
              style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.accent }]}
              onPress={() => router.push(`/(app)/leagues/${id}/seasons/${item.id}` as never)}
            >
              <View style={styles.cardTop}>
                <Heading level={2} style={[styles.cardTitle, { color: theme.colors.primary }]}>{item.name}</Heading>
                <Text style={[styles.statusDot, { color: statusColor(item.status) }]}>
                  ● {item.status}
                </Text>
              </View>
              <Text style={[styles.cardMeta, { color: theme.mutedText }]}>
                {formatDateOnly(item.startDate)} – {formatDateOnly(item.endDate)}
              </Text>
              <View style={styles.cardStats}>
                <Text style={[styles.stat, { color: theme.colors.primary }]}>
                  {item.memberCount} member{item.memberCount !== 1 ? 's' : ''}
                </Text>
                <Text style={[styles.stat, { color: theme.colors.primary }]}>
                  {item.roundCount}/{item.totalRounds} rounds
                </Text>
              </View>
            </Pressable>
          )}
        />
      )}

      <FormModal
        visible={showCreate}
        title="New Season"
        onClose={() => { setShowCreate(false); resetForm(); }}
        onSubmit={handleCreate}
        submitLabel="Create"
        loading={saving}
      >
        <Text style={c.fieldLabel}>Season Name</Text>
        <TextInput
          accessibilityLabel="Season Name"
          style={c.input}
          value={sName} onChangeText={setSName} placeholder="2026 Spring Season"
          placeholderTextColor={neutral.placeholder}
        />
        {!!numErrs.name && <Text style={[styles.fieldError, { color: theme.statusText.danger }]}>{numErrs.name}</Text>}

        <View style={styles.row}>
          <View style={styles.half}>
            <Text style={c.fieldLabel}>Start Date</Text>
            <DateTimeField
              mode="date"
              value={start}
              onChange={v => { setStart(v); if (dateErrs.start || dateErrs.end) setDateErrs(validateDateRange(v, end)); }}
              placeholder="Pick a date"
              disabled={saving}
              borderColor={dateErrs.start ? status.danger : theme.colors.accent}
              accessibilityLabel="Season start date"
            />
            {!!dateErrs.start && <Text style={[styles.fieldError, { color: theme.statusText.danger }]}>{dateErrs.start}</Text>}
          </View>
          <View style={styles.half}>
            <Text style={c.fieldLabel}>End Date</Text>
            <DateTimeField
              mode="date"
              value={end}
              onChange={v => { setEnd(v); if (dateErrs.start || dateErrs.end) setDateErrs(validateDateRange(start, v)); }}
              min={start || undefined}
              placeholder="Pick a date"
              disabled={saving}
              borderColor={dateErrs.end ? status.danger : theme.colors.accent}
              accessibilityLabel="Season end date"
            />
            {!!dateErrs.end && <Text style={[styles.fieldError, { color: theme.statusText.danger }]}>{dateErrs.end}</Text>}
          </View>
        </View>

        <View style={styles.row}>
          <View style={styles.half}>
            <Text style={c.fieldLabel}>Total Rounds</Text>
            <TextInput
              accessibilityLabel="Total Rounds"
              style={c.input}
              value={rounds} onChangeText={setRounds} keyboardType="numeric"
              placeholderTextColor={neutral.placeholder}
            />
            {!!numErrs.rounds && <Text style={[styles.fieldError, { color: theme.statusText.danger }]}>{numErrs.rounds}</Text>}
          </View>
          <View style={styles.half}>
            <Text style={c.fieldLabel}>Rounds Counted (0=all)</Text>
            <TextInput
              accessibilityLabel="Rounds Counted (0 = all)"
              style={c.input}
              value={counted} onChangeText={setCounted} keyboardType="numeric"
              placeholderTextColor={neutral.placeholder}
            />
            {!!numErrs.counted && <Text style={[styles.fieldError, { color: theme.statusText.danger }]}>{numErrs.counted}</Text>}
          </View>
        </View>

        <Text style={c.fieldLabel}>Standing Method</Text>
        <View accessibilityRole="radiogroup" style={styles.segRow}>
          {['TotalNet', 'AverageNet'].map(m => (
            <Pressable accessibilityRole="radio" aria-checked={method === m}
              key={m}
              style={[styles.seg, { borderColor: theme.colors.accent }, method === m && { backgroundColor: theme.colors.primary }]}
              onPress={() => setMethod(m)}
            >
              <Text style={{ color: method === m ? theme.colors.surface : theme.colors.primary, fontSize: fontSize.xs }}>
                {m}
              </Text>
            </Pressable>
          ))}
        </View>
        {!!numErrs.save && <Text accessibilityRole="alert" style={[styles.fieldError, { color: theme.statusText.danger }]}>{numErrs.save}</Text>}
      </FormModal>
    </View>
  );
}

const styles = StyleSheet.create({
  root:         { flex: 1 },
  header:       { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: spacing[5], borderBottomWidth: 1 },
  title:        { fontSize: fontSize.xxl, fontWeight: '700' },
  btn:          { paddingHorizontal: spacing[4], paddingVertical: spacing[2], borderRadius: radius.md },
  btnText:      { fontWeight: '600', fontSize: fontSize.md },
  errorBanner:  { margin: spacing[3], padding: spacing[3], borderRadius: radius.md, backgroundColor: '#fef2f2' },
  empty:        { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing[10] },
  emptyText:    { fontSize: fontSize.lg, textAlign: 'center' },
  list:         { padding: spacing[4], gap: spacing[3] },
  card:         { borderRadius: radius.lg, padding: spacing[4], borderWidth: 1 },
  cardTop:      { flexDirection: 'row', justifyContent: 'space-between', marginBottom: spacing[1] },
  cardTitle:    { fontSize: fontSize.xl, fontWeight: '600' },
  statusDot:    { fontSize: fontSize.xs, fontWeight: '600' },
  cardMeta:     { fontSize: fontSize.xs, marginBottom: spacing[2] },
  cardStats:    { flexDirection: 'row', gap: spacing[4] },
  stat:         { fontSize: fontSize.sm, fontWeight: '500' },
  fieldError:   { fontSize: fontSize.xs, marginTop: spacing[1] },
  row:          { flexDirection: 'row', gap: spacing[2] },
  half:         { flex: 1 },
  segRow:       { flexDirection: 'row', gap: spacing[2], marginTop: spacing[1] },
  seg:          { flex: 1, paddingVertical: spacing[2], borderRadius: radius.md, borderWidth: 1, alignItems: 'center' },
});
