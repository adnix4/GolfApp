/**
 * The "Have GFP set this up" request fields, for an event or a league. Used
 * by the organizer's request form and by the Super Admin entering a request
 * taken by phone.
 */
import { View, Text, TextInput, Pressable, StyleSheet } from 'react-native';
import { useTheme, useClasses, MoneyInput } from '@gfp/ui';
import { FORMAT_OPTIONS, FORMAT_LABELS } from '@gfp/shared-types';
import { fontSize, neutral, radius, spacing } from '@gfp/theme';
import { DateTimeField } from '@/components/DateTimeField';
import type { SetupKind } from '@/lib/api';
import type { SetupFormState } from '@/lib/setupForm';

const LEAGUE_FORMATS = ['Stableford', 'Stroke', 'Match'];
const LEAGUE_FORMAT_LABELS: Record<string, string> = { Stableford: 'Stableford', Stroke: 'Stroke Play', Match: 'Match Play' };
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export function SetupDetailsFields({ kind, form, onChange }: {
  kind: SetupKind;
  form: SetupFormState;
  onChange: <K extends keyof SetupFormState>(key: K, value: SetupFormState[K]) => void;
}) {
  const theme = useTheme();
  const c     = useClasses();
  const event = kind === 'Event';

  const field = (label: string, key: keyof SetupFormState, props: Partial<React.ComponentProps<typeof TextInput>> = {}) => (
    <View style={styles.cell}>
      <Text style={c.fieldLabel}>{label}</Text>
      <TextInput accessibilityLabel={label} style={c.input} placeholderTextColor={neutral.placeholder}
        value={String(form[key])} onChangeText={v => onChange(key, v as never)} {...props} />
    </View>
  );

  return (
    <View>
      <Text style={c.fieldLabel}>{event ? 'Event name' : 'League name'}</Text>
      <TextInput accessibilityLabel={event ? 'Event name' : 'League name'} style={c.input}
        value={form.name} onChangeText={v => onChange('name', v)} maxLength={200}
        placeholder={event ? 'Spring Charity Scramble' : 'Tuesday Night League'} placeholderTextColor={neutral.placeholder} />

      <Choice label="Format" options={event ? [...FORMAT_OPTIONS] : LEAGUE_FORMATS}
        labels={event ? FORMAT_LABELS : LEAGUE_FORMAT_LABELS} value={form.format} onChange={v => onChange('format', v)} />

      {event ? (
        <>
          <Text style={c.fieldLabel}>Preferred date</Text>
          <DateTimeField mode="date" value={form.date} onChange={v => onChange('date', v)}
            borderColor={theme.colors.accent} accessibilityLabel="Preferred date" />
          <View style={styles.row}>
            {field('Course', 'courseName', { placeholder: 'Pine Valley GC', maxLength: 200 })}
            {field('City and state', 'courseLocation', { placeholder: 'Springfield, IL', maxLength: 300 })}
          </View>
          <View style={styles.row}>
            {field('Expected teams', 'teams', { keyboardType: 'number-pad', placeholder: 'e.g. 24' })}
            <View style={styles.cell}>
              <Text style={c.fieldLabel}>Entry fee per golfer</Text>
              <MoneyInput accessibilityLabel="Entry fee per golfer, dollars" style={c.input}
                value={form.fee} onChangeText={v => onChange('fee', v)} placeholder="Free" placeholderTextColor={neutral.placeholder} />
            </View>
          </View>
        </>
      ) : (
        <>
          <Choice label="Handicap system" options={['Club', 'USGA']} value={form.handicapSystem} onChange={v => onChange('handicapSystem', v)} />
          <View style={styles.row}>
            {field('Expected members', 'members', { keyboardType: 'number-pad', placeholder: 'e.g. 40' })}
            {field('Flights', 'flights', { keyboardType: 'number-pad', placeholder: 'e.g. 2' })}
          </View>
          <View style={styles.row}>
            <View style={styles.cell}>
              <Text style={c.fieldLabel}>Season starts</Text>
              <DateTimeField mode="date" value={form.seasonStart} onChange={v => onChange('seasonStart', v)}
                borderColor={theme.colors.accent} accessibilityLabel="Season starts" />
            </View>
            <View style={styles.cell}>
              <Text style={c.fieldLabel}>Season ends</Text>
              <DateTimeField mode="date" value={form.seasonEnd} onChange={v => onChange('seasonEnd', v)}
                min={form.seasonStart || undefined} borderColor={theme.colors.accent} accessibilityLabel="Season ends" />
            </View>
          </View>
          <Choice label="Round day" options={DAYS} value={form.roundDay} onChange={v => onChange('roundDay', form.roundDay === v ? '' : v)} />
          <Choice label="Holes" options={['9', '18']} value={String(form.holes)} onChange={v => onChange('holes', Number(v))} />
          <Text style={c.fieldLabel}>Dues per member</Text>
          <MoneyInput accessibilityLabel="Dues per member, dollars" style={[c.input, styles.narrow]}
            value={form.dues} onChangeText={v => onChange('dues', v)} placeholder="None" placeholderTextColor={neutral.placeholder} />
        </>
      )}

      {/* In a row: a cell's flexBasis is its width there, but would be its height in this column. */}
      <View style={styles.row}>
        {field('Phone (so we can reach you)', 'phone', { keyboardType: 'phone-pad', maxLength: 40, placeholder: 'Optional' })}
      </View>

      <Text style={c.fieldLabel}>{event ? 'Sponsors, auction and anything else' : 'Anything else'}</Text>
      <TextInput accessibilityLabel={event ? 'Sponsors, auction and anything else' : 'Anything else'}
        style={[c.input, styles.notes]} multiline maxLength={2000}
        value={form.notes} onChangeText={v => onChange('notes', v)} placeholderTextColor={neutral.placeholder}
        placeholder={event ? 'Sponsor names and holes, auction items, contests…' : 'Skins, side games, how pairings should work…'} />
    </View>
  );
}

function Choice({ label, options, labels, value, onChange }: {
  label: string; options: string[]; labels?: Record<string, string>; value: string; onChange: (v: string) => void;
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
            <Pressable key={o} accessibilityRole="radio" aria-checked={on}
              style={[styles.seg, { borderColor: theme.colors.accent }, on && { backgroundColor: theme.colors.primary }]}
              onPress={() => onChange(o)}
            >
              <Text style={[styles.segText, { color: on ? theme.buttonLabel : theme.colors.primary }]}>{labels?.[o] ?? o}</Text>
            </Pressable>
          );
        })}
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  row:     { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[3] },
  cell:    { flexGrow: 1, flexShrink: 1, flexBasis: 180 },
  narrow:  { maxWidth: 200 },
  notes:   { minHeight: 80, textAlignVertical: 'top' },
  segRow:  { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2] },
  seg:     { borderWidth: 1, borderRadius: radius.md, paddingVertical: spacing[2], paddingHorizontal: spacing[3] },
  segText: { fontSize: fontSize.sm, fontWeight: '600' },
});
