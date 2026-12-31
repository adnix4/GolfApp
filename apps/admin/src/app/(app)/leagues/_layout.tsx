import React from 'react';
import { View, Text } from 'react-native';
import { Slot } from 'expo-router';
import { useTheme, useClasses, Heading } from '@gfp/ui';
import { fontSize, spacing } from '@gfp/theme';
import { useAuth } from '@/lib/auth';
import { useDocumentTitle } from '@/lib/useDocumentTitle';

// Event staff reach leagues only by typing or bookmarking a URL; the nav
// doesn't offer it. Every league endpoint is organizer-only, so say so here
// rather than let each screen load into a 403 (problemList NAV1a). Covers the
// list, league and season pages.
export default function LeaguesLayout() {
  const { user } = useAuth();
  const isStaff  = user?.role === 'EventStaff';
  return isStaff ? <StaffNotice /> : <Slot />;
}

function StaffNotice() {
  const theme = useTheme();
  const c     = useClasses();
  useDocumentTitle('GFP Leagues');
  return (
    <View style={[c.screen, { padding: spacing[6] }]}>
      <Heading level={1} style={{ fontSize: fontSize.title, fontWeight: '700', color: theme.colors.primary }}>Leagues</Heading>
      <Text style={{ marginTop: spacing[2], fontSize: fontSize.sm, color: theme.mutedText }}>
        Only organizers can see and manage leagues. Ask your organizer.
      </Text>
    </View>
  );
}
