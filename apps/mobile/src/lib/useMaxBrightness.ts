import { useEffect } from 'react';
import * as Brightness from 'expo-brightness';

/** Full screen brightness while a QR code is showing, restored on leaving. */
export function useMaxBrightness() {
  useEffect(() => {
    let saved: number | null = null;
    Brightness.getBrightnessAsync()
      .then(b => {
        saved = b;
        return Brightness.setBrightnessAsync(1.0);
      })
      .catch(() => { /* ignore — not critical */ });

    return () => {
      if (saved !== null) Brightness.setBrightnessAsync(saved).catch(() => {});
    };
  }, []);
}
