import { useState, useCallback } from 'react';
import {
  View, Text, Pressable, StyleSheet, ScrollView,
  TextInput, ActivityIndicator, Platform,
} from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useTheme, useClasses, Heading } from '@gfp/ui';
import { emailBuilderApi } from '@/lib/api';
import { useEmailBuilderData } from '@/lib/queries';
import {
  buildEmailHtml, formatFee,
  DEFAULT_SECTIONS, SECTION_LABELS, type SectionId,
} from '@/lib/emailHtml';
import { fontSize, radius, spacing, status } from '@gfp/theme';

// ── SCREEN ────────────────────────────────────────────────────────────────────

export default function EmailBuilderScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme  = useTheme();
  const c      = useClasses();
  const eventId = id as string;

  const builderQuery = useEmailBuilderData(eventId);
  const builderData  = builderQuery.data ?? null;
  const loading      = builderQuery.isPending;
  const [sections,    setSections]    = useState<SectionId[]>(DEFAULT_SECTIONS);
  // Null until the organizer types one: the default follows the event's name.
  const [subjectEdit, setSubjectEdit] = useState<string | null>(null);
  const subject = subjectEdit ?? (builderData ? `You're invited: ${builderData.eventName}` : '');
  const [toAddress,   setToAddress]   = useState('');
  const [sending,     setSending]     = useState(false);
  const [sendStatus,  setSendStatus]  = useState<'idle' | 'sent' | 'error'>('idle');
  const [sendError,   setSendError]   = useState<string | null>(null);

  const moveSection = useCallback((index: number, direction: 'up' | 'down') => {
    setSections(prev => {
      const next   = [...prev];
      const target = direction === 'up' ? index - 1 : index + 1;
      if (target < 0 || target >= next.length) return prev;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }, []);

  const removeSection = useCallback((id: SectionId) =>
    setSections(prev => prev.filter(s => s !== id)), []);

  const addSection = useCallback((id: SectionId) =>
    setSections(prev => prev.includes(id) ? prev : [...prev, id]), []);

  const handleSend = async () => {
    if (!builderData) return;
    setSendError(null);
    if (!subject.trim()) { setSendError('Subject line is required.'); return; }
    if (!toAddress.trim()) { setSendError('To address is required.'); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toAddress.trim())) {
      setSendError('Enter a valid email address.');
      return;
    }
    setSending(true);
    setSendStatus('idle');
    try {
      const html = buildEmailHtml(builderData, sections, subject);
      await emailBuilderApi.send(eventId, { toAddress: toAddress.trim(), subject, html });
      setSendStatus('sent');
    } catch {
      setSendStatus('error');
    } finally {
      setSending(false);
    }
  };

  const handlePreviewPdf = () => {
    if (!builderData || Platform.OS !== 'web') return;
    const html = buildEmailHtml(builderData, sections, subject || `${builderData.eventName} — Email Preview`);
    const w = (window as any).open('', '_blank');
    if (!w) return;
    w.document.write(html);
    w.document.close();
    w.focus();
    setTimeout(() => w.print(), 400);
  };

  const handleExport = async () => {
    if (!builderData) return;
    try {
      const html = buildEmailHtml(builderData, sections, subject);
      const blob = await emailBuilderApi.export(eventId, html);
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement('a');
      a.href     = url;
      a.download = 'gfp-email.html';
      a.click();
      URL.revokeObjectURL(url);
    } catch { /* silent — user sees no download */ }
  };

  if (loading) {
    return (
      <View style={c.center}>
        <ActivityIndicator size="large" color={theme.colors.primary} />
      </View>
    );
  }

  if (!builderData) {
    return (
      <View style={c.center}>
        <Text style={[styles.errorText, { color: theme.mutedText }]}>
          Failed to load builder data.
        </Text>
      </View>
    );
  }

  const availableToAdd = DEFAULT_SECTIONS.filter(s => !sections.includes(s));

  return (
    <ScrollView style={c.screen}>
      <View style={styles.container}>

        {/* ── SECTION ORDER ── */}
        <View style={[styles.card, { backgroundColor: '#fff' }]}>
          <Heading level={2} style={[styles.cardTitle, { color: theme.colors.primary }]}>Email Sections</Heading>
          <Text style={[styles.cardSub,   { color: theme.mutedText  }]}>
            Use arrows to reorder sections. Remove sections you don't need.
          </Text>

          {sections.map((sId, i) => (
            <View key={sId} style={[styles.sectionRow, { borderColor: '#e0e0e0' }]}>
              <Text style={[styles.sectionLabel, { color: theme.colors.primary }]}>
                {SECTION_LABELS[sId]}
              </Text>
              <View style={styles.sectionActions}>
                <Pressable accessibilityRole="button" accessibilityLabel={`Move ${SECTION_LABELS[sId]} up`}
                  onPress={() => moveSection(i, 'up')}
                  disabled={i === 0}
                  style={[styles.arrowBtn, i === 0 && styles.arrowDisabled]}
                >
                  <Text style={styles.arrowText}>↑</Text>
                </Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel={`Move ${SECTION_LABELS[sId]} down`}
                  onPress={() => moveSection(i, 'down')}
                  disabled={i === sections.length - 1}
                  style={[styles.arrowBtn, i === sections.length - 1 && styles.arrowDisabled]}
                >
                  <Text style={styles.arrowText}>↓</Text>
                </Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${SECTION_LABELS[sId]}`} onPress={() => removeSection(sId)} style={styles.removeBtn}>
                  <Text style={[styles.removeText, { color: theme.statusText.danger }]}>✕</Text>
                </Pressable>
              </View>
            </View>
          ))}

          {availableToAdd.length > 0 && (
            <View style={styles.addRow}>
              <Text style={[styles.addLabel, { color: theme.mutedText }]}>Add section:</Text>
              {availableToAdd.map(sId => (
                <Pressable accessibilityRole="button"
                  key={sId}
                  onPress={() => addSection(sId)}
                  style={[styles.addBtn, { borderColor: theme.colors.primary }]}
                >
                  <Text style={[styles.addBtnText, { color: theme.colors.primary }]}>
                    + {SECTION_LABELS[sId]}
                  </Text>
                </Pressable>
              ))}
            </View>
          )}
        </View>

        {/* ── SEND ── */}
        <View style={[styles.card, { backgroundColor: '#fff' }]}>
          <Heading level={2} style={[styles.cardTitle, { color: theme.colors.primary }]}>Send Email</Heading>

          <Text style={[styles.label, { color: theme.mutedText }]}>Subject line *</Text>
          <TextInput
            accessibilityLabel="Subject line"
            style={[styles.input, { borderColor: '#ddd', color: theme.colors.primary }]}
            value={subject}
            onChangeText={v => { setSubjectEdit(v); if (sendError) setSendError(null); }}
            placeholder="Email subject"
          />

          <Text style={[styles.label, { color: theme.mutedText }]}>To address *</Text>
          <TextInput
            accessibilityLabel="To address"
            style={[styles.input, { borderColor: '#ddd', color: theme.colors.primary }]}
            value={toAddress}
            onChangeText={v => { setToAddress(v); if (sendError) setSendError(null); }}
            placeholder="recipient@example.com"
            keyboardType="email-address"
            autoCapitalize="none"
          />

          {sendError && (
            <View style={styles.sendErrorBox}>
              <Text style={[styles.errorMsg, { color: theme.statusText.danger }]}>{sendError}</Text>
            </View>
          )}

          <View style={styles.buttonRow}>
            <Pressable accessibilityRole="button" accessibilityLabel="Send via SendGrid"
              style={[styles.btn, { backgroundColor: theme.colors.primary }, sending && styles.btnDisabled]}
              onPress={handleSend}
              disabled={sending}
            >
              {sending
                ? <ActivityIndicator color={theme.buttonLabel} size="small" />
                : <Text style={[styles.btnText, { color: theme.buttonLabel }]}>Send via SendGrid</Text>}
            </Pressable>

            {Platform.OS === 'web' && (
              <Pressable accessibilityRole="button"
                style={[styles.btn, styles.btnOutline, { borderColor: status.success }]}
                onPress={handlePreviewPdf}
              >
                <Text style={[styles.btnText, { color: theme.statusText.success }]}>Preview / Print PDF</Text>
              </Pressable>
            )}

            <Pressable accessibilityRole="button"
              style={[styles.btn, styles.btnOutline, { borderColor: theme.colors.primary }]}
              onPress={handleExport}
            >
              <Text style={[styles.btnText, { color: theme.colors.primary }]}>Export HTML</Text>
            </Pressable>
          </View>

          {sendStatus === 'sent' && (
            <Text style={[styles.successMsg, { color: theme.statusText.success }]}>Email sent successfully!</Text>
          )}
          {sendStatus === 'error' && (
            <Text style={[styles.errorMsg, { color: theme.statusText.danger }]}>Send failed. Check SENDGRID_API_KEY.</Text>
          )}
        </View>

        {/* ── PREVIEW INFO ── */}
        <View style={[styles.card, { backgroundColor: '#f9fafb' }]}>
          <Heading level={2} style={[styles.cardTitle, { color: theme.colors.primary }]}>Event Info</Heading>
          <Text style={[styles.cardSub,   { color: theme.mutedText  }]}>
            {builderData.eventName} · {builderData.eventDate}
            {builderData.eventTime ? ` · ${builderData.eventTime}` : ''}
            {builderData.courseName ? `\n⛳ ${builderData.courseName}` : ''}
            {builderData.courseAddress
              ? `\n${builderData.courseAddress}`
              : builderData.eventLocation ? `\n${builderData.eventLocation}` : ''}
            {formatFee(builderData.entryFeeCents) ? `\n💵 ${formatFee(builderData.entryFeeCents)} per golfer` : ''}
            {`\n${builderData.sponsors.length} sponsor(s)`}
            {`\n${builderData.registrationUrl}`}
          </Text>
        </View>

      </View>
    </ScrollView>
  );
}

// ── STYLES ────────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  container:  { padding: spacing[4], gap: spacing[4], maxWidth: 800, alignSelf: 'center', width: '100%' },
  errorText:  { fontSize: fontSize.md },

  card:       {
    borderRadius: radius.lg, padding: spacing[5], gap: spacing[3],
    boxShadow: '0px 1px 4px rgba(0, 0, 0, 0.06)', elevation: 2,
  },
  cardTitle:  { fontSize: fontSize.xl, fontWeight: '700', marginBottom: spacing[0.5] },
  cardSub:    { fontSize: fontSize.sm, lineHeight: 20 },

  sectionRow:     { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: spacing[3], borderBottomWidth: StyleSheet.hairlineWidth },
  sectionLabel:   { fontSize: fontSize.md, fontWeight: '600', flex: 1 },
  sectionActions: { flexDirection: 'row', gap: spacing[1] },
  arrowBtn:       { padding: spacing[2], borderRadius: radius.sm, backgroundColor: '#f0f0f0' },
  arrowDisabled:  { opacity: 0.3 },
  arrowText:      { fontSize: fontSize.md, fontWeight: '700' },
  removeBtn:      { padding: spacing[2], borderRadius: radius.sm, backgroundColor: status.dangerBg },
  removeText:     { fontSize: fontSize.sm, fontWeight: '700' },

  addRow:    { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2], marginTop: spacing[2] },
  addLabel:  { fontSize: fontSize.xs, fontWeight: '600', alignSelf: 'center' },
  addBtn:    { borderWidth: 1, borderRadius: radius.md, paddingHorizontal: spacing[3], paddingVertical: spacing[2] },
  addBtnText:{ fontSize: fontSize.xs, fontWeight: '600' },

  label: { fontSize: fontSize.xs, fontWeight: '600', marginBottom: -4 },
  input: { borderWidth: 1, borderRadius: radius.md, padding: spacing[3], fontSize: fontSize.md },

  buttonRow:   { flexDirection: 'row', gap: spacing[3], marginTop: spacing[1] },
  btn:         { flex: 1, alignItems: 'center', justifyContent: 'center', borderRadius: radius.lg, padding: spacing[3], minHeight: 44 },
  btnOutline:  { backgroundColor: 'transparent', borderWidth: 1.5 },
  btnDisabled: { opacity: 0.5 },
  btnText:     { color: '#fff', fontSize: fontSize.md, fontWeight: '700' },

  sendErrorBox: { backgroundColor: status.dangerBg, borderRadius: radius.md, padding: spacing[3], borderLeftWidth: 3, borderLeftColor: status.danger },
  successMsg: { fontSize: fontSize.sm, fontWeight: '600', textAlign: 'center' },
  errorMsg:   { fontSize: fontSize.sm, fontWeight: '600' },
});
