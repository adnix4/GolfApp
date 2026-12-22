import { useState, useRef } from 'react';
import {
  View, Text, Pressable, TextInput,
  StyleSheet, ActivityIndicator, ScrollView,
  type TextInputInstance,
} from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useTheme, useClasses, Heading } from '@gfp/ui';
import { scoresApi, type QrCollectResult } from '@/lib/api';
import { eventKeys } from '@/lib/queries';
import { decodeQrPayload, type DecodedQrPayload as DecodedPreview } from '@/lib/qrUtils';
import { formatDateTime } from '@gfp/shared-types';
import { fontSize, radius, spacing, status, neutral } from '@gfp/theme';

export default function QrImportScreen() {
  const { id }   = useLocalSearchParams<{ id: string }>();
  const theme    = useTheme();
  const c        = useClasses();
  const queryClient = useQueryClient();

  const [payload,  setPayload]  = useState('');
  const [preview,  setPreview]  = useState<DecodedPreview | null>(null);
  const [decodeErr, setDecodeErr] = useState(false);
  const [loading,  setLoading]  = useState(false);
  const [result,   setResult]   = useState<QrCollectResult | null>(null);
  const [error,    setError]    = useState<string | null>(null);
  const inputRef = useRef<TextInputInstance>(null);

  function handlePayloadChange(text: string) {
    setPayload(text);
    setResult(null);
    setError(null);
    if (!text.trim()) { setPreview(null); setDecodeErr(false); return; }
    const decoded = decodeQrPayload(text.trim());
    setPreview(decoded);
    setDecodeErr(!decoded);
  }

  function handleReset() {
    setPayload(''); setPreview(null); setDecodeErr(false);
    setResult(null); setError(null);
    inputRef.current?.focus();
  }

  async function handleImport() {
    if (!payload.trim()) return;
    setLoading(true); setError(null); setResult(null);
    try {
      const res = await scoresApi.qrCollect(id, payload.trim());
      setResult(res);
      // The Leaderboard and Scoring tabs read the board from the cache.
      queryClient.invalidateQueries({ queryKey: eventKeys.leaderboard(id) });
      setPayload(''); setPreview(null); setDecodeErr(false);
    } catch (e: any) {
      setError(e.message ?? 'Import failed.');
    } finally {
      setLoading(false);
    }
  }

  const canImport = !!payload.trim() && !decodeErr && !loading;

  return (
    <ScrollView style={styles.page} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Heading level={1} style={[c.title, styles.title]}>QR Score Import</Heading>
      <Text style={[styles.subtitle, { color: theme.mutedText }]}>
        Use a USB barcode scanner or paste the QR payload from a player's mobile scorecard.
        The scanner acts as a keyboard — focus the field and scan.
      </Text>

      {/* Input field */}
      <View style={[styles.inputCard, { borderColor: decodeErr ? status.danger : preview ? status.success : '#e0e0e0' }]}>
        <TextInput
          ref={inputRef}
          style={[styles.input, { color: theme.colors.primary }]}
          value={payload}
          onChangeText={handlePayloadChange}
          placeholder="Scan QR code or paste payload here…"
          placeholderTextColor={neutral.placeholder}
          multiline
          numberOfLines={4}
          autoFocus
          editable={!loading}
          accessibilityLabel="QR payload input"
        />
        {payload.length > 0 && (
          <Pressable accessibilityRole="button" onPress={handleReset} style={styles.clearBtn} accessibilityLabel="Clear">
            <Text style={[styles.clearText, { color: theme.mutedText }]}>✕ Clear</Text>
          </Pressable>
        )}
      </View>

      {/* Decode preview */}
      {preview && !decodeErr && (
        <View style={[styles.previewCard, { backgroundColor: status.successBg, borderColor: '#b7e4c7' }]}>
          <Heading level={2} style={[styles.previewTitle, { color: '#1a6b3c' }]}>✓ Payload decoded</Heading>
          <PreviewRow label="Team"       value={preview.teamName} />
          <PreviewRow label="Event Code" value={preview.eventCode} />
          <PreviewRow label="Holes"      value={`${preview.holeCount} score${preview.holeCount !== 1 ? 's' : ''}`} />
          {preview.part != null && (
            <PreviewRow label="Part"     value={`${preview.part} of ${preview.total}`} />
          )}
          <PreviewRow
            label="Captured"
            value={preview.ts ? formatDateTime(new Date(preview.ts * 1000)) : 'Unknown'}
          />
        </View>
      )}

      {decodeErr && (
        <View style={styles.decodeError}>
          <Text style={styles.decodeErrorText}>⚠ Could not decode payload — check the QR code and try again.</Text>
        </View>
      )}

      {/* Import button */}
      <Pressable
        onPress={handleImport}
        disabled={!canImport}
        style={[
          styles.importBtn,
          { backgroundColor: theme.colors.primary },
          !canImport && { opacity: 0.4 },
        ]}
        accessibilityRole="button"
      >
        {loading
          ? <ActivityIndicator color={theme.buttonLabel} />
          : <Text style={[styles.importBtnText, { color: theme.buttonLabel }]}>Import Scores</Text>}
      </Pressable>

      {/* Result */}
      {error && (
        <View style={[c.errorBox, styles.errorBox]}>
          <Text style={c.errorText}>{error}</Text>
        </View>
      )}

      {result && (
        <View style={[styles.resultCard, { borderColor: result.conflicts > 0 ? status.warning : status.success }]}>
          <Heading level={2} style={[styles.resultTitle, { color: result.conflicts > 0 ? theme.statusText.warning : '#1a6b3c' }]}>
            {result.conflicts > 0 ? '⚠ Import completed with conflicts' : '✓ Import successful'}
          </Heading>
          <PreviewRow label="Team"            value={result.teamName} />
          <PreviewRow label="Scores Imported" value={String(result.scoresImported)} />
          {result.conflicts > 0 && (
            <>
              <PreviewRow label="Conflicts" value={String(result.conflicts)} />
              {result.conflictDetails.map((c, i) => (
                <Text key={i} style={[styles.conflictLine, { color: theme.statusText.danger }]}>
                  Hole {c.holeNumber}: existing {c.existingScore} vs QR {c.qrScore}
                </Text>
              ))}
            </>
          )}
        </View>
      )}
    </ScrollView>
  );
}

function PreviewRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.previewRow}>
      <Text style={styles.previewLabel}>{label}</Text>
      <Text style={styles.previewValue}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  page:    { flex: 1, backgroundColor: '#f7f8fa' },
  content: { padding: spacing[8], gap: spacing[4], maxWidth: 680, width: '100%', alignSelf: 'center' },

  title:    { marginBottom: spacing[1] },        // title + subtitle
  subtitle: { fontSize: fontSize.md, lineHeight: 20, marginBottom: spacing[1] },

  inputCard: { backgroundColor: '#fff', borderWidth: 2, borderRadius: radius.lg, padding: spacing[1], minHeight: 100 },
  input:     { fontSize: fontSize.md, padding: spacing[3], minHeight: 88, textAlignVertical: 'top', fontFamily: 'monospace' },
  clearBtn:  { alignSelf: 'flex-end', paddingHorizontal: spacing[3], paddingBottom: spacing[2] },
  clearText: { fontSize: fontSize.xs, fontWeight: '600' },

  previewCard:  { borderWidth: 1.5, borderRadius: radius.lg, padding: spacing[4], gap: spacing[2] },
  previewTitle: { fontSize: fontSize.md, fontWeight: '800', marginBottom: spacing[1] },
  previewRow:   { flexDirection: 'row', gap: spacing[2] },
  previewLabel: { fontSize: fontSize.sm, fontWeight: '600', color: '#555', width: 100 },
  previewValue: { fontSize: fontSize.sm, color: '#222', flex: 1 },

  decodeError:     { backgroundColor: status.warningBg, borderRadius: radius.md, padding: spacing[3], borderLeftWidth: 3, borderLeftColor: status.warning },
  decodeErrorText: { color: '#7d6608', fontSize: fontSize.sm, fontWeight: '600' },

  importBtn:     { borderRadius: radius.lg, paddingVertical: spacing[4], alignItems: 'center' },
  importBtnText: { fontSize: fontSize.xl, fontWeight: '800', color: '#fff' },

  errorBox:  { marginBottom: 0 },   // the parent's gap spaces it

  resultCard:    { borderWidth: 1.5, borderRadius: radius.lg, padding: spacing[4], gap: spacing[2], backgroundColor: '#fff' },
  resultTitle:   { fontSize: fontSize.lg, fontWeight: '800', marginBottom: spacing[1] },
  conflictLine:  { fontSize: fontSize.xs, paddingLeft: spacing[2] },
});
