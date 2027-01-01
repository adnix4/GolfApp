/**
 * QrCamera — reads QR codes with the device's camera (Scan tab, QR1).
 *
 * Uses the `qr` library on every browser rather than the built-in
 * BarcodeDetector, which Safari doesn't have: one reader to test, and it reads
 * a full 18-hole scorecard code in a few milliseconds.
 *
 * Browsers only offer the camera on a secure page (https, or localhost).
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import decodeQR from 'qr/decode.js';
import { useTheme, useClasses } from '@gfp/ui';
import { createRepeatFilter } from '@/lib/qrUtils';
import { fontSize, radius, spacing } from '@gfp/theme';

/** Time between reads: quick enough to feel instant, easy on a phone's battery. */
const READ_EVERY_MS = 120;
/** Codes are read at no more than this many pixels a side. */
const MAX_READ_PX = 1080;

/** What went wrong with the camera, for staff at the desk. */
function cameraProblem(e: unknown): string {
  const name = e instanceof Error ? e.name : '';
  if (name === 'NotAllowedError') return 'The camera is blocked. Allow it for this site in your browser settings, then try again.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera was found on this device.';
  if (name === 'NotReadableError') return 'The camera is in use by another app. Close it, then try again.';
  return "The camera couldn't be started. Try again, or use the field below.";
}

interface Props {
  onScan: (text: string) => void;
  /** True while the last scan is being handled: new codes wait. */
  paused: boolean;
}

export function QrCamera({ onScan, paused }: Props) {
  const theme = useTheme();
  const c     = useClasses();
  const [on,      setOn]      = useState(false);
  const [ready,   setReady]   = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  // The read loop outlives renders, so it takes the latest props from here.
  const live = useRef({ onScan, paused });
  useEffect(() => { live.current = { onScan, paused }; });

  function start() {
    setProblem(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setProblem('This browser only allows the camera on a secure (https) page. Use the field below instead.');
      return;
    }
    setOn(true);
  }

  useEffect(() => {
    if (!on) return;
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const canvas   = document.createElement('canvas');
    const ctx      = canvas.getContext('2d', { willReadFrequently: true });
    const isNew    = createRepeatFilter();

    function stop(why: string | null) {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach(t => t.stop());
      setReady(false);
      setOn(false);
      setProblem(why);
    }

    function read() {
      if (stopped) return;
      const video = videoRef.current;
      // The square in the middle: exactly what the preview shows.
      const side = video ? Math.min(video.videoWidth, video.videoHeight) : 0;
      if (video && ctx && side > 0) {
        const size = Math.min(side, MAX_READ_PX);
        if (canvas.width !== size) canvas.width = canvas.height = size;
        ctx.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, size, size);
        let text: string | null = null;
        try { text = decodeQR(ctx.getImageData(0, 0, size, size)); } catch { /* no code in this frame */ }
        if (text && isNew(text, live.current.paused, Date.now())) live.current.onScan(text);
      }
      timer = setTimeout(read, READ_EVERY_MS);
    }

    (async () => {
      try {
        const opened = await navigator.mediaDevices.getUserMedia({
          audio: false,
          // A scorecard code is dense, so ask for a sharp picture from the back camera.
          video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
        });
        // Left the page while the browser was still asking for permission.
        if (stopped) { opened.getTracks().forEach(t => t.stop()); return; }
        stream = opened;
        stream.getVideoTracks()[0]?.addEventListener('ended', () => stop('The camera stopped. Start it again to keep scanning.'));
        const video = videoRef.current!;
        video.srcObject = stream;
        await video.play();
        if (stopped) return;
        setReady(true);
        read();
      } catch (e) {
        stop(cameraProblem(e));
      }
    })();

    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach(t => t.stop());
    };
  }, [on]);

  return (
    <View style={styles.wrap}>
      {on && (
        <View style={styles.frame}>
          <video ref={videoRef} muted playsInline aria-label="Camera preview" style={videoStyle} />
          {!ready && <ActivityIndicator color="#fff" style={StyleSheet.absoluteFill} />}
        </View>
      )}
      {on && <Text style={[styles.hint, c.muted]}>Hold the code inside the square. Move closer if it isn’t picked up.</Text>}
      {problem && (
        <View style={[c.errorBox, styles.problem]}>
          <Text style={c.errorText}>{problem}</Text>
        </View>
      )}
      <Pressable
        onPress={on ? () => { setReady(false); setOn(false); } : start}
        style={[styles.btn, on ? { borderColor: theme.colors.primary } : { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary }]}
        accessibilityRole="button"
      >
        <Text style={[styles.btnText, { color: on ? theme.colors.primary : theme.buttonLabel }]}>
          {on ? 'Stop Camera' : 'Start Camera'}
        </Text>
      </Pressable>
    </View>
  );
}

const videoStyle: CSSProperties = { width: '100%', height: '100%', objectFit: 'cover', display: 'block' };

const styles = StyleSheet.create({
  wrap:    { gap: spacing[3] },
  frame:   { width: '100%', maxWidth: 420, aspectRatio: 1, alignSelf: 'center', backgroundColor: '#111', borderRadius: radius.lg, overflow: 'hidden' },
  hint:    { fontSize: fontSize.sm, textAlign: 'center' },
  problem: { marginBottom: 0 },   // the gap spaces it
  btn:     { borderWidth: 1.5, borderRadius: radius.lg, paddingVertical: spacing[4], alignItems: 'center' },
  btnText: { fontSize: fontSize.lg, fontWeight: '700' },
});
