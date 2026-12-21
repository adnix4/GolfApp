import { useEffect, useState } from 'react';
import { Image, Text, StyleSheet } from 'react-native';
import { fontSize, spacing } from '@gfp/theme';
import { useTheme } from '@gfp/ui';
import { logoSizeAdvice, logoSizeMessage } from '@/lib/logoSize';

/**
 * A warning under a logo preview when the logo is too small to stay sharp on
 * the TV scoreboard (U7h). Measures the image as loaded; says nothing while it
 * loads, if it fails to load, or when it is big enough.
 */
export function LogoSizeHint({ uri }: { uri: string }) {
  const theme = useTheme();
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    setMessage(null);
    if (!uri) return;
    let cancelled = false;
    Image.getSize(
      uri,
      (width, height) => {
        if (cancelled) return;
        const advice = logoSizeAdvice(width, height, uri);
        setMessage(advice ? logoSizeMessage(advice) : null);
      },
      () => { /* unreadable: the preview shows that already */ },
    );
    return () => { cancelled = true; };
  }, [uri]);

  if (!message) return null;
  return <Text style={[styles.warning, { color: theme.statusText.warning }]} accessibilityLiveRegion="polite">{message}</Text>;
}

const styles = StyleSheet.create({
  warning: { fontSize: fontSize.xs, fontWeight: '600', marginBottom: spacing[1] },
});
