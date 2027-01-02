import { useState, useEffect, useRef } from 'react';
import {
  View, Text, TextInput, Pressable, StyleSheet,
  ActivityIndicator, KeyboardAvoidingView, ScrollView, Platform,
} from 'react-native';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { useObserve } from 'expo-observe';
import { useTheme, useClasses, Heading, LiveRegion, GlyphText } from '@gfp/ui';
import { FORMAT_LABELS, formatDate } from '@gfp/shared-types';
import { GfpLogo } from '@/components/GfpLogo';
import { useSession } from '@/lib/session';
import { CheckInQr } from '@/components/CheckInCode';
import { joinEvent, fetchActiveEvents, type ActiveEventSummary, type JoinEventResponse } from '@/lib/api';
import { registerForPushNotifications } from '@/lib/pushNotifications';
import { fontSize, minTouchTarget, radius, spacing, status, neutral } from '@gfp/theme';
import { useLineClamp } from '@/lib/a11y';

type Step = 'pick' | 'join' | 'verify' | 'waiting';

// `color` is the pill's text (on a 13% tint of itself), so each clears 4.5:1.
const STATUS_LABELS: Record<string, { label: string; color: string }> = {
  Registration: { label: 'Registration Open', color: '#2e7d32' },
  Active:       { label: 'Day of Event',       color: '#1565c0' },
  Scoring:      { label: 'In Progress',         color: '#b34700' },
};

function formatEventDate(iso: string | null): string {
  return formatDate(iso, { weekday: 'short', year: undefined });
}

function resendWaitText(seconds: number): string {
  const wait = seconds < 90 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`;
  return `The last code we sent still works. Check your spam folder too. You can ask for a new one in ${wait}.`;
}

export default function JoinScreen() {
  const clamp = useLineClamp();
  const theme  = useTheme();
  const c      = useClasses();
  const router = useRouter();
  const { session, loading, deviceId, setSession, endedNotice, dismissEndedNotice } = useSession();
  const { preEventId } = useLocalSearchParams<{ preEventId?: string }>();
  const { markInteractive } = useObserve();

  const [step,          setStep]          = useState<Step>('pick');
  const [events,        setEvents]        = useState<ActiveEventSummary[]>([]);
  const [eventsLoading, setEventsLoading] = useState(true);
  const [selected,      setSelected]      = useState<ActiveEventSummary | null>(null);
  const [eventCode,     setEventCode]     = useState('');
  const [email,         setEmail]         = useState('');
  const [error,         setError]         = useState<string | null>(null);
  const [joining,       setJoining]       = useState(false);
  const [showManual,    setShowManual]    = useState(false);

  // Email verification step (A3) — the server emails a 6-digit one-time code
  // the first time this device joins with a given email.
  const [verifyCode, setVerifyCode] = useState('');
  const [resent,     setResent]     = useState(false);
  // Set when the server declined to send another code yet (EA7).
  const [resendWait, setResendWait] = useState<number | null>(null);

  // Free-agent waiting state — stored so "Check Again" can re-poll with same credentials
  const [waitingEventCode, setWaitingEventCode] = useState('');
  const [waitingEmail,     setWaitingEmail]     = useState('');
  const [waitingName,      setWaitingName]      = useState('');
  const [waitingEventName, setWaitingEventName] = useState('');
  const [waitingCode,      setWaitingCode]      = useState<string | null>(null);

  // Opened while already in an event: straight to the card. Not for a join made
  // on this screen: storing its session would bring us here too, and override
  // enterEvent's move to the pre-flight check (or a guest's to the auction).
  const joinedHere = useRef(false);
  useEffect(() => {
    if (!loading && session && !joinedHere.current) router.replace('/scorecard');
  // eslint-disable-next-line react-hooks/exhaustive-deps -- expo-router's router is a module singleton, so its identity never changes
  }, [loading, session]);

  // TTI for a golfer without a session: the event list is up and tappable.
  // With a session this screen only redirects, and the scorecard marks instead.
  useEffect(() => {
    if (!loading && !session && !eventsLoading) markInteractive();
  }, [loading, session, eventsLoading, markInteractive]);

  useEffect(() => {
    fetchActiveEvents().then(data => {
      setEvents(data);
      setEventsLoading(false);
      if (preEventId) {
        const found = data.find(e => e.id === preEventId);
        if (found) {
          setSelected(found);
          setEventCode(found.eventCode);
          setError(null);
          setStep('join');
        }
      }
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot on mount: preEventId is a launch param, already present when this runs
  }, []);

  function selectEvent(evt: ActiveEventSummary) {
    setSelected(evt);
    setEventCode(evt.eventCode);
    setError(null);
    setStep('join');
  }

  function continueWithCode() {
    const code = eventCode.trim().toUpperCase();
    if (!code) { setError('Enter an event code first.'); return; }
    // A typed code for a listed event selects it, so the event card and
    // "Not registered yet? Sign up" show just as when it is picked from the
    // list. Draft (test-mode) events are not listed and join by code alone.
    setSelected(events.find(e => e.eventCode.toUpperCase() === code) ?? null);
    setError(null);
    setStep('join');
  }

  /** Shared landing logic once the server returns a real join payload. */
  async function enterEvent(data: JoinEventResponse, code: string, emailT: string) {
    // A guest is team-less by design, not by queue position — they go straight
    // in. Only a free agent genuinely awaiting a team gets the waiting screen.
    if (data.awaitingAssignment && !data.isGuest) {
      // Free agent registered but not yet assigned to a team — show waiting screen
      setWaitingEventCode(code);
      setWaitingEmail(emailT);
      setWaitingName(`${data.player.firstName} ${data.player.lastName}`);
      setWaitingEventName(data.event.name);
      setWaitingCode(data.player.isCheckedIn ? null : data.player.checkInCode ?? null);
      setStep('waiting');
      return;
    }

    joinedHere.current = true;
    await setSession(data);
    // Never throws; resolves to an outcome and logs real failures itself, so a
    // broken push setup no longer hides behind a swallowed promise (D5).
    void registerForPushNotifications(data.player.id, data.sessionToken);
    // Preflight checks the device for a round of scoring (battery, storage,
    // connectivity) — irrelevant to a guest who is only here to bid.
    router.replace(data.isGuest ? '/(scoring)/auction' : '/preflight');
  }

  async function handleJoin() {
    const code   = eventCode.trim().toUpperCase();
    const emailT = email.trim().toLowerCase();
    if (!code)   { setError('Event code is required.');    return; }
    if (!emailT) { setError('Email address is required.'); return; }
    setError(null);
    setJoining(true);
    try {
      const data = await joinEvent(code, emailT, deviceId);

      if (data.verificationRequired) {
        // First join from this device — the server emailed a one-time code.
        setVerifyCode('');
        setResent(false);
        setResendWait(null);
        setStep('verify');
        return;
      }

      await enterEvent(data, code, emailT);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Could not join event. Check your code and email.');
    } finally {
      setJoining(false);
    }
  }

  async function handleVerify() {
    const code   = eventCode.trim().toUpperCase();
    const emailT = email.trim().toLowerCase();
    const otp    = verifyCode.trim();
    if (!otp) { setError('Enter the code from your email.'); return; }
    setError(null);
    setJoining(true);
    try {
      const data = await joinEvent(code, emailT, deviceId, otp);
      await enterEvent(data, code, emailT);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Could not verify the code. Please try again.');
    } finally {
      setJoining(false);
    }
  }

  async function handleResend() {
    setError(null);
    setResent(false);
    setResendWait(null);
    setJoining(true);
    try {
      // A join call without a code emails a fresh one, unless one just went out.
      const data = await joinEvent(eventCode.trim().toUpperCase(), email.trim().toLowerCase(), deviceId);
      if (data.verificationResendSeconds) {
        setResendWait(data.verificationResendSeconds);
        return;
      }
      setVerifyCode('');
      setResent(true);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Could not resend the code. Please try again.');
    } finally {
      setJoining(false);
    }
  }

  async function handleCheckAgain() {
    setError(null);
    setJoining(true);
    try {
      const data = await joinEvent(waitingEventCode, waitingEmail, deviceId);

      if (data.awaitingAssignment) {
        // Still not assigned — stay on waiting screen, just update the name in case it changed
        setWaitingName(`${data.player.firstName} ${data.player.lastName}`);
        setWaitingCode(data.player.isCheckedIn ? null : data.player.checkInCode ?? null);
        return;
      }

      // Assigned! Enter the normal join flow.
      await enterEvent(data, waitingEventCode, waitingEmail);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Could not check status. Please try again.');
    } finally {
      setJoining(false);
    }
  }

  if (loading) {
    return (
      <View style={[styles.center, { backgroundColor: theme.pageBackground }]}>
        <ActivityIndicator size="large" color={theme.colors.primary} />
      </View>
    );
  }

  // ── LOGO ─────────────────────────────────────────────────────────────────────

  const logo = (
    <View style={styles.logoRow}>
      <GfpLogo variant="onLight" size={56} decorative />
      <Text accessibilityRole="text" style={[styles.logoTitle, { color: theme.colors.primary }]}>GFP Scorer</Text>
      <Text style={[styles.logoSub,   { color: theme.mutedText }]}>Golf Fundraiser Pro</Text>
    </View>
  );

  // ── WAITING STEP (free agent awaiting team assignment) ────────────────────────

  if (step === 'waiting') {
    return (
      <KeyboardAvoidingView
        style={c.screen}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          {logo}

          <View style={[styles.card, { backgroundColor: theme.colors.surface }]}>
            <Text style={styles.waitingIcon}>⏳</Text>
            <Heading level={1} style={[styles.heading, { color: theme.colors.primary }]}>
              Awaiting Team Assignment
            </Heading>
            <Text style={[styles.sub, { color: theme.mutedText }]}>
              <Text style={{ fontWeight: '700' }}>{waitingName}</Text>, you're in the free agent pool for{' '}
              <Text style={{ fontWeight: '700' }}>{waitingEventName}</Text>.{'\n\n'}
              The organizer will assign you to a team before the event starts. Tap{' '}
              <Text style={{ fontWeight: '700' }}>Check Again</Text> on the day of the event.
            </Text>

            <LiveRegion message={error}>
              {error && (
                <View style={c.errorBox}>
                  <Text style={c.errorText}>{error}</Text>
                </View>
              )}
            </LiveRegion>

            <View style={[styles.waitingInfoBox, { backgroundColor: theme.colors.primary + '0d', borderColor: theme.colors.primary + '33' }]}>
              <Text style={[styles.waitingInfoLabel, { color: theme.colors.primary }]}>Your registration</Text>
              <GlyphText style={[styles.waitingInfoRow,  { color: theme.mutedText }]}>{`📧 ${waitingEmail}`}</GlyphText>
              <GlyphText style={[styles.waitingInfoRow,  { color: theme.mutedText }]}>🏌️ Free agent pool</GlyphText>
            </View>

            {waitingCode && (
              <View style={styles.waitingCode}>
                <CheckInQr code={waitingCode} size={200} />
                <Text style={[styles.sub, { color: theme.mutedText }]}>Your check-in code. Show it to staff when you arrive.</Text>
              </View>
            )}

            <Pressable
              style={({ pressed }) => [
                styles.joinBtn,
                { backgroundColor: pressed ? theme.buttonPressed : theme.colors.primary },
                joining && { opacity: 0.6 },
              ]}
              onPress={handleCheckAgain}
              disabled={joining}
              accessibilityRole="button"
              accessibilityLabel="Check if you have been assigned to a team"
            >
              {joining
                ? <ActivityIndicator color={theme.buttonLabel} />
                : <Text style={[styles.joinBtnText, { color: theme.buttonLabel }]}>Check Again</Text>}
            </Pressable>

            <Pressable
              style={({ pressed }) => [styles.waitingBackBtn, { borderColor: theme.colors.primary, opacity: pressed ? 0.7 : 1 }]}
              onPress={() => { setStep('pick'); setError(null); }}
              accessibilityRole="button"
            >
              <Text style={[styles.waitingBackBtnText, { color: theme.colors.primary }]}>
                Back to Home
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    );
  }

  // ── VERIFY STEP (A3 — one-time email code before the session is minted) ──────

  if (step === 'verify') {
    return (
      <KeyboardAvoidingView
        style={c.screen}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          {logo}

          <Pressable
            onPress={() => { setStep('join'); setError(null); }}
            style={styles.backBtn}
            accessibilityRole="button"
          >
            <GlyphText style={[styles.backBtnText, { color: theme.mutedText }]}>
              ← Use a different email
            </GlyphText>
          </Pressable>

          <View style={[styles.card, { backgroundColor: theme.colors.surface }]}>
            <Text style={styles.verifyIcon} aria-hidden>📬</Text>
            <Heading level={1} style={[styles.heading, { color: theme.colors.primary }]}>Check Your Email</Heading>
            <Text style={[styles.sub, { color: theme.mutedText }]}>
              We sent a 6-digit code to{' '}
              <Text style={{ fontWeight: '700' }}>{email.trim().toLowerCase()}</Text>.{'\n'}
              Enter it below to verify it's really you.
            </Text>

            <LiveRegion message={error}>
              {error && (
                <View style={c.errorBox}>
                  <Text style={c.errorText}>{error}</Text>
                </View>
              )}
            </LiveRegion>

            {resent && !error && (
              <View style={styles.resentBox}>
                <GlyphText style={styles.resentText}>A new code is on its way. ✉️</GlyphText>
              </View>
            )}

            <LiveRegion message={resendWait && !error ? resendWaitText(resendWait) : null}>
              {resendWait && !error && (
                <View style={styles.resentBox}>
                  <Text style={styles.resentText}>{resendWaitText(resendWait)}</Text>
                </View>
              )}
            </LiveRegion>

            <Text style={c.fieldLabel} nativeID="join-verify-code-label">Verification Code</Text>
            <TextInput accessibilityLabel="Verification Code" accessibilityLabelledBy="join-verify-code-label"
              style={[c.inputLg, styles.codeInput]}
              value={verifyCode}
              onChangeText={v => { setVerifyCode(v.replace(/[^0-9]/g, '')); setResent(false); setResendWait(null); }}
              placeholder="••••••"
              placeholderTextColor={neutral.placeholder}
              keyboardType="number-pad"
              autoComplete="one-time-code"
              textContentType="oneTimeCode"
              maxLength={6}
              returnKeyType="done"
              onSubmitEditing={handleVerify}
              editable={!joining}
              autoFocus
            />

            <Pressable
              style={({ pressed }) => [
                styles.joinBtn,
                { backgroundColor: pressed ? theme.buttonPressed : theme.colors.primary },
                joining && { opacity: 0.6 },
              ]}
              onPress={handleVerify}
              disabled={joining}
              accessibilityRole="button"
              accessibilityLabel="Verify code and join event"
            >
              {joining
                ? <ActivityIndicator color={theme.buttonLabel} />
                : <Text style={[styles.joinBtnText, { color: theme.buttonLabel }]}>Verify & Join</Text>}
            </Pressable>

            <Pressable
              onPress={handleResend}
              disabled={joining}
              style={styles.resendBtn}
              accessibilityRole="button"
              accessibilityLabel="Email me a new code"
            >
              <Text style={[styles.resendBtnText, { color: theme.mutedText }]}>
                Didn't get it? Resend code
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    );
  }

  // ── JOIN STEP ─────────────────────────────────────────────────────────────────

  if (step === 'join') {
    const statusMeta = selected ? STATUS_LABELS[selected.status] : null;

    return (
      <KeyboardAvoidingView
        style={c.screen}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          {logo}

          <Pressable accessibilityRole="button" onPress={() => { setStep('pick'); setError(null); }} style={styles.backBtn}>
            <GlyphText style={[styles.backBtnText, { color: theme.mutedText }]}>
              ← Choose a different tournament
            </GlyphText>
          </Pressable>

          {selected && (
            <View style={[styles.selectedCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.primary + '44' }]}>
              <View style={styles.selectedCardTop}>
                <Text style={[styles.selectedName, { color: theme.colors.primary }]} numberOfLines={2}>
                  {selected.name}
                </Text>
                {statusMeta && (
                  <View style={[styles.statusPill, { backgroundColor: statusMeta.color + '22' }]}>
                    <Text style={[styles.statusPillText, { color: statusMeta.color }]}>
                      {statusMeta.label}
                    </Text>
                  </View>
                )}
              </View>
              <Text style={[styles.selectedMeta, { color: theme.mutedText }]} numberOfLines={2}>
                {[
                  selected.orgName,
                  selected.courseName,
                  selected.courseCity && selected.courseState
                    ? `${selected.courseCity}, ${selected.courseState}`
                    : null,
                  selected.startAt ? formatEventDate(selected.startAt) : null,
                ].filter(Boolean).join(' · ')}
              </Text>
              <Text style={[styles.formatLabel, { color: theme.mutedText }]}>
                {FORMAT_LABELS[selected.format] ?? selected.format}
              </Text>
            </View>
          )}

          <View style={[styles.card, { backgroundColor: theme.colors.surface }]}>
            <Heading level={1} style={[styles.heading, { color: theme.colors.primary }]}>Enter Your Email</Heading>
            <Text style={[styles.sub, { color: theme.mutedText }]}>
              Use the email address you registered with.
            </Text>

            <LiveRegion message={error}>
              {error && (
                <View style={c.errorBox}>
                  <Text style={c.errorText}>{error}</Text>
                </View>
              )}
            </LiveRegion>

            {!selected && (
              <>
                <Text style={c.fieldLabel} nativeID="join-email-step-code-label">Event Code</Text>
                <TextInput accessibilityLabel="Event Code" accessibilityLabelledBy="join-email-step-code-label"
                  style={c.inputLg}
                  value={eventCode}
                  onChangeText={v => setEventCode(v.toUpperCase())}
                  placeholder="e.g. ABC12345"
                  placeholderTextColor={neutral.placeholder}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  editable={!joining}
                />
              </>
            )}

            <Text style={c.fieldLabel} nativeID="join-email-label">Your Email</Text>
            <TextInput accessibilityLabel="Your Email" accessibilityLabelledBy="join-email-label"
              style={c.inputLg}
              value={email}
              onChangeText={setEmail}
              placeholder="you@example.com"
              placeholderTextColor={neutral.placeholder}
              autoCapitalize="none"
              keyboardType="email-address"
              autoComplete="email"
              returnKeyType="done"
              onSubmitEditing={handleJoin}
              editable={!joining}
              autoFocus
            />

            <Pressable
              style={({ pressed }) => [
                styles.joinBtn,
                { backgroundColor: pressed ? theme.buttonPressed : theme.colors.primary },
                joining && { opacity: 0.6 },
              ]}
              onPress={handleJoin}
              disabled={joining}
              accessibilityRole="button"
              accessibilityLabel="Join event"
            >
              {joining
                ? <ActivityIndicator color={theme.buttonLabel} />
                : <Text style={[styles.joinBtnText, { color: theme.buttonLabel }]}>Join Event</Text>}
            </Pressable>
          </View>

          {selected?.status === 'Registration' && (
            <View style={styles.registerSection}>
              <View style={styles.orDivider}>
                <View style={[styles.orLine, { backgroundColor: theme.colors.accent + '55' }]} />
                <Text style={[styles.orText, { color: theme.mutedText }]}>or</Text>
                <View style={[styles.orLine, { backgroundColor: theme.colors.accent + '55' }]} />
              </View>
              <Pressable
                style={({ pressed }) => [
                  styles.registerBtn,
                  { borderColor: theme.colors.primary, opacity: pressed ? 0.7 : 1 },
                ]}
                onPress={() => router.push({
                  pathname: '/(auth)/register',
                  params: {
                    eventId:          selected.id,
                    eventName:        selected.name,
                    freeAgentEnabled: selected.freeAgentEnabled ? '1' : '0',
                  },
                })}
                accessibilityRole="button"
                accessibilityLabel="Sign up for this event"
              >
                <Text style={[styles.registerBtnText, { color: theme.colors.primary }]}>
                  Not registered yet? Sign up →
                </Text>
              </Pressable>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    );
  }

  // ── PICK STEP ─────────────────────────────────────────────────────────────────

  return (
    <KeyboardAvoidingView
      style={c.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        {logo}

        {/* The saved event disappeared from the server (see SessionProvider). */}
        {endedNotice && (
          <View style={styles.noticeBox}>
            <Text style={styles.noticeText}>{endedNotice}</Text>
            <Pressable onPress={dismissEndedNotice} accessibilityRole="button" accessibilityLabel="Dismiss notice">
              <Text style={styles.noticeDismiss}>Dismiss</Text>
            </Pressable>
          </View>
        )}

        <Heading level={2} style={[styles.sectionHeading, { color: theme.colors.primary }]}>
          Select Your Tournament
        </Heading>

        {eventsLoading ? (
          <View style={styles.loadingRow}>
            <ActivityIndicator size="small" color={theme.colors.primary} />
            <Text style={[styles.loadingText, { color: theme.mutedText }]}>
              Loading tournaments…
            </Text>
          </View>
        ) : events.length === 0 ? (
          <View style={[styles.emptyBox, { backgroundColor: theme.colors.surface }]}>
            <Text style={[styles.emptyText, { color: theme.mutedText }]}>
              No tournaments are currently open.
            </Text>
            <Text style={[styles.emptyHint, { color: theme.mutedText }]}>
              Use the event code below if you have one.
            </Text>
          </View>
        ) : (
          events.map(evt => {
            const st = STATUS_LABELS[evt.status];
            const meta = [
              evt.courseCity && evt.courseState ? `${evt.courseCity}, ${evt.courseState}` : null,
              evt.startAt ? formatEventDate(evt.startAt) : null,
            ].filter(Boolean).join(' · ');

            return (
              <Pressable
                key={evt.id}
                style={({ pressed }) => [
                  styles.eventCard,
                  { backgroundColor: theme.colors.surface, opacity: pressed ? 0.82 : 1 },
                ]}
                onPress={() => selectEvent(evt)}
                accessibilityRole="button"
                accessibilityLabel={`Select ${evt.name}`}
              >
                <View style={styles.eventCardBody}>
                  <Text style={[styles.eventName, { color: theme.colors.primary }]} numberOfLines={2}>
                    {evt.name}
                  </Text>
                  <Text style={[styles.eventOrg, { color: theme.mutedText }]} numberOfLines={clamp(1)}>
                    {evt.orgName}
                  </Text>
                  {meta.length > 0 && (
                    <Text style={[styles.eventMeta, { color: theme.mutedText }]} numberOfLines={clamp(1)}>
                      {meta}
                    </Text>
                  )}
                  <View style={styles.badgeRow}>
                    <View style={[styles.badge, { backgroundColor: theme.colors.primary + '18' }]}>
                      <Text style={[styles.badgeText, { color: theme.colors.primary }]}>
                        {FORMAT_LABELS[evt.format] ?? evt.format}
                      </Text>
                    </View>
                    {st && (
                      <View style={[styles.badge, { backgroundColor: st.color + '18' }]}>
                        <Text style={[styles.badgeText, { color: st.color }]}>{st.label}</Text>
                      </View>
                    )}
                  </View>
                </View>
                <Text style={[styles.chevron, { color: theme.colors.primary }]} aria-hidden>›</Text>
              </Pressable>
            );
          })
        )}

        {/* Manual code entry */}
        <Pressable
          onPress={() => setShowManual(v => !v)}
          style={styles.manualToggle}
          accessibilityRole="button"
          aria-expanded={showManual}
        >
          <GlyphText style={[styles.manualToggleText, { color: theme.mutedText }]}>
            {showManual ? 'Hide ↑' : 'Have a different event code? ↓'}
          </GlyphText>
        </Pressable>

        {showManual && (
          <View style={[styles.card, { backgroundColor: theme.colors.surface }]}>
            <LiveRegion message={error}>
              {error && (
                <View style={c.errorBox}>
                  <Text style={c.errorText}>{error}</Text>
                </View>
              )}
            </LiveRegion>
            <Text style={c.fieldLabel} nativeID="join-code-label">Event Code</Text>
            <TextInput accessibilityLabel="Event Code" accessibilityLabelledBy="join-code-label"
              style={c.inputLg}
              value={eventCode}
              onChangeText={v => { setEventCode(v.toUpperCase()); setError(null); }}
              placeholder="e.g. ABC12345"
              placeholderTextColor={neutral.placeholder}
              autoCapitalize="characters"
              autoCorrect={false}
              returnKeyType="done"
              onSubmitEditing={continueWithCode}
            />
            <Pressable
              style={({ pressed }) => [
                styles.joinBtn,
                { backgroundColor: pressed ? theme.buttonPressed : theme.colors.primary },
              ]}
              onPress={continueWithCode}
              accessibilityRole="button"
            >
              <Text style={[styles.joinBtnText, { color: theme.buttonLabel }]}>Continue</Text>
            </Pressable>
          </View>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  center:  { flex: 1, justifyContent: 'center', alignItems: 'center' },
  scroll:  { flexGrow: 1, padding: spacing[5], paddingBottom: spacing[10] },

  logoRow:   { alignItems: 'center', marginBottom: spacing[8], marginTop: spacing[4] },
  logoTitle: { fontSize: fontSize.display, fontWeight: '800', marginTop: spacing[2] },
  logoSub:   { fontSize: fontSize.sm, fontWeight: '500', marginTop: spacing[1] },

  sectionHeading: { fontSize: fontSize.xl, fontWeight: '700', marginBottom: spacing[4] },

  // Loading / empty
  loadingRow:  { flexDirection: 'row', alignItems: 'center', gap: spacing[3], paddingVertical: spacing[6], justifyContent: 'center' },
  loadingText: { fontSize: fontSize.md },
  emptyBox:    { borderRadius: radius.lg, padding: spacing[6], alignItems: 'center', marginBottom: spacing[2] },
  emptyText:   { fontSize: fontSize.lg, fontWeight: '600', textAlign: 'center' },
  emptyHint:   { fontSize: fontSize.sm, textAlign: 'center', marginTop: spacing[2] },

  // Event cards
  eventCard: {
    borderRadius: radius.xl, padding: spacing[4], marginBottom: spacing[3],
    flexDirection: 'row', alignItems: 'center',
    boxShadow: '0px 1px 6px rgba(0, 0, 0, 0.06)', elevation: 2,
  },
  eventCardBody: { flex: 1 },
  eventName:     { fontSize: fontSize.xl, fontWeight: '700', marginBottom: spacing[1] },
  eventOrg:      { fontSize: fontSize.sm, fontWeight: '500', marginBottom: spacing[0.5] },
  eventMeta:     { fontSize: fontSize.xs, marginBottom: spacing[2] },
  badgeRow:      { flexDirection: 'row', gap: spacing[2], flexWrap: 'wrap' },
  badge:         { borderRadius: radius.sm, paddingHorizontal: spacing[2], paddingVertical: spacing[1] },
  badgeText:     { fontSize: fontSize.xxs, fontWeight: '600' },
  chevron:       { fontSize: fontSize.display, fontWeight: '300', marginLeft: spacing[2] },

  // Manual entry toggle
  manualToggle:    { alignItems: 'center', paddingVertical: spacing[4] },
  manualToggleText: { fontSize: fontSize.md },

  // Join step — back button
  backBtn:     { marginBottom: spacing[3], minHeight: minTouchTarget, justifyContent: 'center', alignSelf: 'flex-start' },
  backBtnText: { fontSize: fontSize.md, fontWeight: '500' },

  // Selected event mini-card
  selectedCard: {
    borderRadius: radius.lg, padding: spacing[4], marginBottom: spacing[4],
    borderWidth: 1,
    boxShadow: '0px 1px 4px rgba(0, 0, 0, 0.05)', elevation: 1,
  },
  selectedCardTop: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: spacing[2], marginBottom: spacing[1] },
  selectedName:    { fontSize: fontSize.xl, fontWeight: '700', flex: 1 },
  selectedMeta:    { fontSize: fontSize.sm, marginTop: spacing[0.5] },
  formatLabel:     { fontSize: fontSize.xs, marginTop: spacing[1] },
  statusPill:      { borderRadius: radius.sm, paddingHorizontal: spacing[2], paddingVertical: spacing[1], flexShrink: 0 },
  statusPillText:  { fontSize: fontSize.xxs, fontWeight: '600' },

  // Email entry card
  card: {
    borderRadius: radius.xl, padding: spacing[6], marginBottom: spacing[4],
    boxShadow: '0px 2px 10px rgba(0, 0, 0, 0.07)', elevation: 3,
  },
  heading: { fontSize: fontSize.xxl, fontWeight: '800', marginBottom: spacing[1] },
  sub:     { fontSize: fontSize.md, marginBottom: spacing[5] },
  joinBtn: {
    marginTop: spacing[6], paddingVertical: spacing[4],
    borderRadius: radius.lg, alignItems: 'center',
  },
  joinBtnText: { fontSize: fontSize.xl, fontWeight: '700', color: '#fff' },

  noticeBox: {
    backgroundColor: status.warningBg, borderColor: status.warning, borderWidth: 1, borderRadius: radius.lg,
    padding: spacing[3], marginBottom: spacing[4], flexDirection: 'row', alignItems: 'center', gap: spacing[3],
  },
  noticeText:    { flex: 1, color: '#6d4c00', fontSize: fontSize.md },
  noticeDismiss: { color: '#6d4c00', fontSize: fontSize.sm, fontWeight: '700' },

  // Verify step (A3 email one-time code)
  verifyIcon: { fontSize: 40, textAlign: 'center', marginBottom: spacing[2] },
  codeInput:  { textAlign: 'center', fontSize: fontSize.title, fontWeight: '700', letterSpacing: 10 },
  resentBox: {
    backgroundColor: '#f1f8e9', borderRadius: radius.md, padding: spacing[3], marginBottom: spacing[2],
    borderLeftWidth: 3, borderLeftColor: '#7cb342',
  },
  resentText:    { color: '#33691e', fontSize: fontSize.md },
  resendBtn:     { alignItems: 'center', paddingVertical: spacing[4], marginTop: spacing[1] },
  resendBtnText: { fontSize: fontSize.md, fontWeight: '500', textDecorationLine: 'underline' },

  registerSection: { marginTop: spacing[1] },
  orDivider: { flexDirection: 'row', alignItems: 'center', marginVertical: spacing[4], gap: spacing[3] },
  orLine:    { flex: 1, height: 1 },
  orText:    { fontSize: fontSize.sm, fontWeight: '500' },
  registerBtn: {
    borderWidth: 1.5, borderRadius: radius.lg,
    paddingVertical: spacing[4], alignItems: 'center',
  },
  registerBtnText: { fontSize: fontSize.lg, fontWeight: '600' },

  // Waiting step
  waitingIcon:      { fontSize: 48, textAlign: 'center', marginBottom: spacing[3] },
  waitingCode:      { alignItems: 'center', gap: spacing[2], marginTop: spacing[4] },
  waitingInfoBox:   { borderRadius: radius.lg, borderWidth: 1, padding: spacing[4], marginTop: spacing[4], marginBottom: spacing[1], gap: spacing[2] },
  waitingInfoLabel: { fontSize: fontSize.xs, fontWeight: '700', textTransform: 'uppercase', marginBottom: spacing[1] },
  waitingInfoRow:   { fontSize: fontSize.md },
  waitingBackBtn:   {
    borderWidth: 1.5, borderRadius: radius.lg,
    paddingVertical: spacing[4], alignItems: 'center', marginTop: spacing[3],
  },
  waitingBackBtnText: { fontSize: fontSize.lg, fontWeight: '600' },
});
