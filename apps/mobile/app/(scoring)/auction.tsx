import { useState, useEffect, useCallback, useRef } from 'react';
import {
  View, Text, Pressable, StyleSheet, FlatList,
  Modal, ScrollView, ActivityIndicator, Image, Platform,
  KeyboardAvoidingView, Keyboard, useWindowDimensions,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useTheme, MoneyInput, useClasses, Heading, LiveRegion, GlyphText, plainSpeech } from '@gfp/ui';
import {
  formatCentsShort, dollarsToCents, centsToMoneyValue, useLiveAuction,
  needsPaymentMethod, minimumBidCents, isDonationItem, usesProxyBidding, auctionTypeLabel,
  bidTone, buildBidConfirmation, type BidTone,
  buyNowOffered, buyNowThresholdCents, buildBuyNowConfirmation,
  formatDateTime, useTimedMessage,
} from '@gfp/shared-types';
import { useSession } from '@/lib/session';
import { CheckInCodeButton } from '@/components/CheckInCode';
import { notify } from '@/lib/notify';
import { useLineClamp, useReducedMotion } from '@/lib/a11y';
import {
  fetchAuctionItems, placeBid, pledge, buyNow,
  fetchPlayerBidHistory, fetchActiveAuctionSession,
  raiseHand,
  resolveUrl,
  fetchMyCheckout,
  AuctionItemDto, AuctionSessionDto, PlayerBidHistoryItem, CheckoutCartDto,
} from '@/lib/api';
import { checkoutCounts, checkoutHeadline } from '@/lib/checkoutSummary';
import { describeBidError } from '@/lib/bidMessages';
import {
  canQueueOffline, enqueueBid, isTransientFailure, newRequestId, useBidQueue, QUEUE_MAX_AGE_MS,
} from '@/lib/bidQueue';
import { fontSize, minTouchTarget, radius, spacing, status, neutral, type ThemeContextValue } from '@gfp/theme';

type Tab = 'items' | 'history' | 'live';

// Phase 3 realtime: SignalR is primary; the 15 s HTTP poll is a fallback that
// only runs while the hub is disconnected (see useLiveAuction).
const FALLBACK_POLL_MS = 15_000;
const BASE = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:5000';

type AuctionSnapshot = { items: AuctionItemDto[]; session: AuctionSessionDto | null };

/**
 * How the item's current price reads to THIS golfer: the status text shades
 * darkened for the org surface (the old #27ae60 green was 2.87:1 on white).
 */
function toneColor(tone: BidTone, theme: ThemeContextValue): string {
  return tone === 'winning' ? theme.statusText.success : tone === 'outbid' ? theme.statusText.danger : '#1a1a1a';
}

// Full-screen photo viewer. Window-based sizing (not % of parent) so the photo
// always fits the view; the ScrollView catches any remaining overflow. Rendered
// in two spots (standalone + nested in the bid modal) — see the call sites.
function PhotoViewer({ url, screenWidth, screenHeight, onClose }: {
  url:          string | null;
  screenWidth:  number;
  screenHeight: number;
  onClose:      () => void;
}) {
  return (
    <Modal visible={url !== null} animationType="fade" transparent onRequestClose={onClose}>
      <View style={styles.photoViewerOverlay}>
        <ScrollView contentContainerStyle={styles.photoViewerScroll}>
          {url && (
            <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel="Close photo">
              <Image aria-hidden
                source={{ uri: resolveUrl(url) }}
                style={{ width: screenWidth - 24, height: screenHeight * 0.75 }}
                resizeMode="contain"
              />
            </Pressable>
          )}
          <Text style={styles.photoViewerHint}>Tap the photo to close</Text>
        </ScrollView>
        <Pressable
          style={styles.photoViewerClose}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close photo"
        >
          <Text style={styles.photoViewerCloseText}>✕</Text>
        </Pressable>
      </View>
    </Modal>
  );
}

export default function AuctionScreen() {
  const clamp = useLineClamp();
  const theme  = useTheme();
  const c      = useClasses();
  const router = useRouter();
  const reduceMotion = useReducedMotion();
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const { session, networkTier } = useSession();
  const player = session?.player;
  // Bids confirmed with no connection, waiting to send (lib/bidQueue.ts).
  const queuedBids = useBidQueue(st => st.queued).filter(q => q.playerId === player?.id);
  const eventId = session?.event?.id;
  const eventCode = session?.event?.eventCode;

  // Mirrors the server gate (AuctionBidRules.NeedsPaymentMethod): a saved card
  // is required ONLY until the golfer checks in. This screen used to test
  // hasPaymentMethod alone, which blocked checked-in golfers the server would
  // have accepted. session.tsx refreshes isCheckedIn on the status poll.
  const cardRequired = needsPaymentMethod(
    !!player?.hasPaymentMethod, !!player?.isCheckedIn,
  );
  // Checked in with no card — worth saying out loud, since the golfer may have
  // been staring at the "add a card" banner right up until check-in.
  const bidsUnlockedByCheckIn = !player?.hasPaymentMethod && !!player?.isCheckedIn;

  const [tab, setTab]             = useState<Tab>('items');
  const [history, setHistory]     = useState<PlayerBidHistoryItem[]>([]);
  const [historyError, setHistoryError] = useState(false);
  const [selectedItem, setSelectedItem] = useState<AuctionItemDto | null>(null);
  // Full-screen photo viewer — set by tapping an item thumbnail in the list.
  const [expandedPhotoUrl, setExpandedPhotoUrl] = useState<string | null>(null);
  const [bidAmt, setBidAmt]       = useState('');
  const [bidding, setBidding]     = useState(false);
  // Bid failures show up inline, right under the amount field. A dialog was the
  // wrong place for this even on native — the golfer's next move is to change
  // the number they just typed, and it is the only place a web build can put it.
  const [bidError, setBidError]   = useState<string | null>(null);
  // Guards the synchronous window.confirm on web only — see handleBid.
  const bidInFlightRef = useRef(false);
  const [raisingHand, setRaisingHand] = useState(false);
  // "Hand raised" confirmation: 6 s and read out (MCAG 1.3.2).
  const handRaised = useTimedMessage<string>();
  // Winnings. A closed lot drops straight out of the list, so without this the
  // golfer's only sign they won anything was a status string on a My Bids row.
  const [cart, setCart] = useState<CheckoutCartDto | null>(null);

  // Live auction snapshot: SignalR bid/pledge/close events trigger a coalesced
  // refetch so amounts update without a manual pull-to-refresh. The hook keys
  // its hub subscription on eventCode; the fetcher closes over eventId.
  // The golfer's session personalizes the list: each lot they have bid on comes
  // back with `mine` (their standing amount + Winning/Outbid), resolved by the
  // server against the very price it returns (U7i/U7j).
  const playerId     = player?.id;
  const sessionToken = session?.sessionToken;
  const fetchAuction = useCallback(async (): Promise<AuctionSnapshot | null> => {
    if (!eventId) return null;
    try {
      const [items, sessionData] = await Promise.all([
        fetchAuctionItems(eventId, playerId && sessionToken ? { playerId, sessionToken } : undefined),
        fetchActiveAuctionSession(eventId),
      ]);
      return { items, session: sessionData };
    } catch {
      return null;
    }
  }, [eventId, playerId, sessionToken]);

  const { data, loading, error: loadError, lastUpdated, refresh } = useLiveAuction<AuctionSnapshot>({
    baseUrl:        BASE,
    eventCode,
    fetchAuction,
    pollIntervalMs: FALLBACK_POLL_MS,
  });

  const items       = data?.items ?? [];
  const liveSession = data?.session ?? null;

  // Overlapping history fetches still happen while My Bids is open (a hub burst
  // and a poll can land together), and an older response arriving late would
  // show a stale status. Only the newest request is allowed to write.
  const historyReqRef = useRef(0);

  const loadHistory = useCallback(async () => {
    if (!player?.id || !session?.sessionToken) return;
    const req = ++historyReqRef.current;
    try {
      const rows = await fetchPlayerBidHistory(player.id, session.sessionToken);
      if (req === historyReqRef.current) {
        setHistory(rows);
        setHistoryError(false);
      }
    } catch {
      // Deliberately silent: this re-runs on every refresh while My Bids is
      // open, and a dialog raised behind the golfer every 15 s would be worse
      // than a stale row. The last known rows are kept, and the tab shows an
      // inline banner instead.
      if (req === historyReqRef.current) setHistoryError(true);
    }
  }, [player?.id, session?.sessionToken]);

  // Only the My Bids tab reads the history now: the item cards take the golfer's
  // standing from the list itself (item.mine). It used to be fetched after EVERY
  // snapshot from any tab — the second request per golfer per refresh that U7i
  // removed. While My Bids is open it still follows each snapshot.
  useEffect(() => {
    if (tab === 'history') loadHistory();
  }, [tab, loadHistory, lastUpdated]);

  // Winnings, refreshed whenever the auction data changes — an ItemClosed event
  // is exactly when a golfer becomes a winner.
  const loadCart = useCallback(async () => {
    if (!player?.id || !session?.sessionToken) return;
    try { setCart(await fetchMyCheckout(player.id, session.sessionToken)); }
    catch { /* non-critical: the banner just stays hidden */ }
  }, [player?.id, session?.sessionToken]);

  useEffect(() => { loadCart(); }, [loadCart, items.length]);

  async function handleRaiseHand() {
    if (!eventId || raisingHand) return;
    setRaisingHand(true);
    try {
      await raiseHand(eventId);
      handRaised.show("Hand raised. The auctioneer can see you're bidding.");
    } catch { /* non-critical — ignore */ }
    finally { setRaisingHand(false); }
  }

  /**
   * Validates, then reads the amount back to the golfer before anything posts.
   *
   * Only the dialog is new here — the floor checks still report inline under the
   * amount field, because the golfer's next move after one of those is to edit
   * the number they just typed, not to dismiss a box.
   */
  function handleBid(item: AuctionItemDto) {
    if (!player?.id) return;
    const isDonation = isDonationItem(item.auctionType);
    const cents = dollarsToCents(bidAmt);
    if (cents <= 0) {
      setBidError('Enter an amount greater than zero.');
      return;
    }
    // Client-side floor check, so the common mistake is caught before a round
    // trip. The server still decides — another golfer's bid can raise the bar
    // between this render and the request landing.
    const min = minimumBidCents(item);
    if (cents < min) {
      setBidError(isDonation
        ? `The smallest pledge for this item is ${fmt(min)}.`
        : `Bids start at ${fmt(min)} for this item.`);
      return;
    }
    setBidError(null);

    // Web only, and deliberately so. A setState would not flush in time to
    // block a second tap on web — hence a ref. It cannot get stranded: the
    // themed DialogHost runs the Cancel handler on every dismissal (Escape,
    // backdrop tap), and submitBid clears it in `finally`.
    //
    // Native keeps no guard: the dialog is modal, so the Bid button underneath
    // cannot be tapped while it is up. If notify() ever falls back to a system
    // Alert (no host mounted), Android dismisses it on back without calling any
    // handler, and a ref would then block every later bid with no message at
    // all — the D12 dead-button failure exactly.
    if (Platform.OS === 'web') {
      if (bidInFlightRef.current) return;
      bidInFlightRef.current = true;
    }

    const prompt = buildBidConfirmation(item, cents);
    const last   = prompt.buyNow;
    notify(prompt.title, prompt.message, [
      { text: 'Cancel', style: 'cancel', onPress: () => { bidInFlightRef.current = false; } },
      // The last chance (U6): this bid reaches 75% of the buy-now price and
      // would take the offer away for everyone, so offer the purchase first.
      ...(last ? [{
        text: last.label, style: 'secondary' as const,
        onPress: () => { void submitBuyNow(item, last.priceCents); },
      }] : []),
      { text: prompt.confirmLabel, onPress: () => { void submitBid(item, cents); } },
    // A payment check: always asks, never offers "don't show again".
    ], { highlight: item.title, payment: true, ...(last ? { kind: 'warning' as const } : {}) });
  }

  /** The Buy it now button: confirm the posted price, then buy (U6). */
  function handleBuyNow(item: AuctionItemDto) {
    if (!player?.id || item.buyNowPriceCents == null) return;
    const price = item.buyNowPriceCents;
    setBidError(null);
    if (Platform.OS === 'web') {           // same double-tap guard as handleBid
      if (bidInFlightRef.current) return;
      bidInFlightRef.current = true;
    }
    const prompt = buildBuyNowConfirmation({ title: item.title, buyNowPriceCents: price });
    notify(prompt.title, prompt.message, [
      { text: 'Cancel', style: 'cancel', onPress: () => { bidInFlightRef.current = false; } },
      { text: prompt.confirmLabel, onPress: () => { void submitBuyNow(item, price); } },
    ], { highlight: item.title, payment: true });
  }

  /**
   * Buys at the posted price. Never queued offline: the offer can be withdrawn
   * by anyone's bid, so a purchase sent later could land on a lot that's gone.
   */
  async function submitBuyNow(item: AuctionItemDto, priceCents: number) {
    if (!player?.id) return;
    if (networkTier === 'offline') {
      setBidError("Buying it now needs a connection. Try again when you're back online.");
      bidInFlightRef.current = false;
      return;
    }
    setBidding(true);
    try {
      await buyNow(item.id, player.id, priceCents, session!.sessionToken, newRequestId());
      notify("It's yours",
        `You bought ${item.title} for ${fmt(priceCents)}. You pay at checkout.`,
        undefined, { highlight: item.title });
      setBidAmt('');
      setSelectedItem(null);
      refresh();
      loadCart();
    } catch (e: unknown) {
      setBidError(describeBidError(e instanceof Error ? e.message : ''));
      refresh();
    } finally {
      setBidding(false);
      bidInFlightRef.current = false;
    }
  }

  /**
   * Posts the amount the golfer confirmed. Takes `cents` as an argument rather
   * than re-reading `bidAmt`: on native the dialog sits over a live field, and
   * what gets charged must be the number they were shown.
   */
  async function submitBid(item: AuctionItemDto, cents: number) {
    if (!player?.id) return;
    const isDonation = isDonationItem(item.auctionType);
    // One id for this bid however many times it is sent: if the request below
    // dies after the server took it, the queued resend is recognised, not
    // placed again.
    const requestId = newRequestId();
    const queueIt = async (attempted: boolean) => {
      await enqueueBid({
        requestId, eventId: eventId!, playerId: player.id, itemId: item.id,
        itemTitle: item.title, kind: isDonation ? 'pledge' : 'bid',
        amountCents: cents, queuedAt: Date.now(), attempted,
      });
      notify(
        isDonation ? 'Pledge queued' : 'Bid queued',
        `No connection right now. Your ${fmt(cents)} ${isDonation ? 'pledge' : 'bid'} on ${item.title} ` +
        `will be sent as soon as you're back online. If it can't be sent within ` +
        `${QUEUE_MAX_AGE_MS / 60_000} minutes it won't be placed.`,
        undefined,
        { highlight: item.title },
      );
      setBidAmt('');
      setSelectedItem(null);
    };

    // Offline before we start: a Silent lot or silent pledge waits in the
    // queue; a Live lot can't — the auctioneer has moved on by the time it lands.
    if (networkTier === 'offline') {
      if (canQueueOffline(item.auctionType)) {
        await queueIt(false);
      } else {
        setBidError("Live bidding needs a connection. Try again when you're back online.");
      }
      bidInFlightRef.current = false;
      return;
    }

    setBidding(true);
    try {
      if (isDonation) {
        await pledge(item.id, player.id, cents, session!.sessionToken, requestId);
        notify('Pledge recorded', `Thank you — your ${fmt(cents)} pledge is in.`, undefined, { highlight: item.title });
      } else {
        const res = await placeBid(item.id, player.id, cents, session!.sessionToken, requestId);
        // A proxy bid can be accepted and lose in the same breath — someone
        // else's standing max was already higher. Saying "Bid placed!" and
        // nothing else would leave that golfer thinking they were in the lead.
        notify(
          res.isWinning ? 'You\'re the high bidder' : 'Bid placed — you were outbid',
          usesProxyBidding(item.auctionType)
            ? res.isWinning
              ? `The bid is at ${fmt(res.currentHighBidCents)}. We'll bid for you up to ${fmt(cents)}.`
              : `Another golfer's maximum is higher. The bid is now ${fmt(res.currentHighBidCents)}.`
            : 'Bid placed!',
          undefined,
          { highlight: item.title },
        );
      }
      setBidAmt('');
      setSelectedItem(null);
      refresh();
    } catch (e: unknown) {
      // No answer at all (the signal dropped mid-send): queue it rather than
      // make the golfer retype it. The shared requestId makes this safe even if
      // the first send actually landed.
      if (isTransientFailure(e) && canQueueOffline(item.auctionType)) {
        await queueIt(true);
        return;
      }
      setBidError(describeBidError(e instanceof Error ? e.message : ''));
      // Someone else may have raised the item since this screen last rendered —
      // pull the current amounts in so the message and the label agree.
      refresh();
    } finally {
      setBidding(false);
      bidInFlightRef.current = false;
    }
  }

  const fmt = formatCentsShort;

  const currentLiveItem = liveSession?.currentItemId
    ? items.find(i => i.id === liveSession.currentItemId) ?? null
    : null;

  // Re-derive the open modal's item from the live list so its "current bid"
  // reflects incoming bids instead of the snapshot taken when it was tapped.
  const liveSelectedItem = selectedItem
    ? items.find(i => i.id === selectedItem.id) ?? selectedItem
    : null;

  // Extended counts as open — an item that extends on a last-30-second bid is at
  // its hottest, and dropping it here made it vanish from the golfer's list at
  // exactly that moment. Matches the server (AuctionService.GetPublicItemsAsync).
  const openItems = items.filter(i => i.status === 'Open' || i.status === 'Extended');

  // "You won 2 items — $40 to pay": the won-items banner, shown and spoken.
  const wonLine = cart && cart.lines.length > 0
    ? checkoutHeadline(cart.lines) + (cart.outstandingCents > 0
      ? ` — ${formatCentsShort(cart.outstandingCents)} to pay`
      : checkoutCounts(cart.lines).awaitingPickup ? ' — paid, ready to collect' : ' — paid')
    : '';

  if (!eventId) return (
    <View style={styles.center}>
      <Text style={{ color: theme.mutedText }}>No active event session.</Text>
    </View>
  );

  if (loading) return (
    <View style={styles.center}>
      <ActivityIndicator size="large" color={theme.colors.primary} />
    </View>
  );

  return (
    <View style={c.screen}>
      {/* Load error banner */}
      {loadError && (
        <View style={styles.errorBanner}>
          <Text style={[styles.errorBannerText, { color: theme.statusText.danger }]}>Could not load auction data. Pull down to retry.</Text>
        </View>
      )}

      {/* Bids confirmed offline, not yet sent */}
      {queuedBids.length > 0 && (
        <View style={styles.paymentWarning}>
          <Text style={[styles.paymentWarningText, { color: theme.statusText.warning }]}>
            ⏳ {queuedBids.length === 1 ? '1 bid is' : `${queuedBids.length} bids are`} waiting
            to send — {queuedBids.length === 1 ? 'it goes' : 'they go'} out when you're back online.
          </Text>
        </View>
      )}

      {/* Won something. Sits above the card prompt because collecting an item
          you already won matters more than bidding on the next one. */}
      {cart && cart.lines.length > 0 && (
        <Pressable
          style={styles.wonBanner}
          onPress={() => router.push('/auction-checkout')}
          accessibilityRole="button"
          // One name, led by the visible action (voice control) and without the
          // 🎉 and → that TalkBack read as "party popper" and "right arrow".
          accessibilityLabel={`${cart.outstandingCents > 0 ? 'Check Out' : 'View'}, ${plainSpeech(wonLine)}`}
        >
          <View style={styles.paymentWarningRow}>
            <Text style={styles.wonBannerText}>
              🎉 {wonLine}
            </Text>
            <Text style={[styles.wonBannerLink, { color: theme.statusText.success }]}>
              {cart.outstandingCents > 0 ? 'Check Out →' : 'View →'}
            </Text>
          </View>
        </Pressable>
      )}

      {/* No payment method — and not yet checked in, so bidding is still locked */}
      {cardRequired && (
        <Pressable
          style={styles.paymentWarning}
          onPress={() => router.push('/payment-setup')}
          accessibilityRole="button"
          // Starts with the visible "Set Up" so voice control finds it; read whole,
          // it was the sentence plus "Set Up right arrow".
          accessibilityLabel="Set up a card to bid"
          accessibilityHint="Or check in at the registration desk"
        >
          <View style={styles.paymentWarningRow}>
            <Text style={[styles.paymentWarningText, { color: theme.statusText.warning }]}>
              Add a card to bid — or check in at the registration desk.
            </Text>
            <Text style={[styles.paymentWarningLink, { color: theme.statusText.warning }]}>Set Up →</Text>
          </View>
        </Pressable>
      )}

      {/* Guests have no Team tab, so their check-in code opens from here. */}
      {session?.isGuest && <CheckInCodeButton style={styles.checkInCode} />}

      {/* Checked in without a card — bidding is open, say so */}
      {bidsUnlockedByCheckIn && (
        <View style={styles.checkedInNotice}>
          <Text style={[styles.checkedInNoticeText, { color: theme.statusText.success }]}>
            You're checked in — no card needed to bid.
          </Text>
        </View>
      )}

      {/* Live auction banner */}
      {liveSession?.isActive && (
        <View style={[styles.liveBanner]}>
          <GlyphText style={styles.liveBannerText}>🔴 LIVE AUCTION IN PROGRESS</GlyphText>
        </View>
      )}

      {/* Tab selector */}
      <View accessibilityRole="tablist" style={styles.tabRow}>
        {([['items', 'Auction'], ['live', 'Live'], ['history', 'My Bids']] as [Tab, string][]).map(([t, label]) => (
          <Pressable accessibilityRole="tab" aria-selected={tab === t}
            key={t}
            onPress={() => setTab(t)}
            style={[styles.tabBtn, tab === t && { borderBottomColor: theme.colors.primary }]}
          >
            <Text style={[styles.tabLabel, { color: tab === t ? theme.colors.primary : theme.mutedText }]}>
              {label}
            </Text>
          </Pressable>
        ))}
      </View>

      {/* Items tab */}
      {tab === 'items' && (
        <FlatList
          data={openItems}
          keyExtractor={i => i.id}
          contentContainerStyle={{ padding: spacing[4], paddingBottom: spacing[10] }}
          refreshing={loading}
          onRefresh={refresh}
          renderItem={({ item }) => {
            const isDonation = isDonationItem(item.auctionType);
            // Where this golfer stands on this item: their own standing bid and
            // whether it is still in front.
            const mine = item.mine ?? null;
            const tone = bidTone(mine);
            return (
              <Pressable accessibilityRole="button"
                style={[styles.card, { backgroundColor: theme.colors.surface }]}
                onPress={() => { setSelectedItem(item); setBidAmt(''); setBidError(null); }}
              >
                <View style={styles.cardRow}>
                  {/* Thumbnail only — tapping it expands the photo full-screen
                      (nested Pressable wins over the card's bid-modal press). */}
                  {item.photoUrls.length > 0 && (
                    <Pressable
                      onPress={() => setExpandedPhotoUrl(item.photoUrls[0])}
                      accessibilityRole="imagebutton"
                      accessibilityLabel={`View photo of ${item.title}`}
                    >
                      <Image aria-hidden
                        source={{ uri: resolveUrl(item.photoUrls[0]) }}
                        style={styles.cardThumb}
                        resizeMode="cover"
                      />
                    </Pressable>
                  )}
                  <View style={styles.cardBody}>
                    <Heading level={3} style={[styles.itemTitle, { color: theme.colors.primary }]}>{item.title}</Heading>
                    <Text style={{ color: theme.mutedText, fontSize: fontSize.xs }}>
                      {auctionTypeLabel(item.auctionType)}
                      {item.closesAt ? `  · Closes: ${formatDateTime(item.closesAt)}` : ''}
                    </Text>
                    {isDonation ? (
                      <>
                        {/* Pledges stack rather than compete, so this stays the
                            green "money raised" line for everyone. */}
                        <Text style={{ color: theme.statusText.success, fontWeight: '700', marginTop: spacing[1] }}>
                          Raised: {fmt(item.totalRaisedCents)}
                          {item.goalCents ? ` / ${fmt(item.goalCents)}` : ''}
                        </Text>
                        {mine && (
                          <Text style={{ color: theme.mutedText, fontSize: fontSize.xs, marginTop: spacing[0.5] }}>
                            You Pledged: {fmt(mine.amountCents)}
                          </Text>
                        )}
                      </>
                    ) : (
                      <>
                        {/* Green when this golfer leads, red when they have been
                            outbid, black when they have not bid. The word after
                            the amount carries the same meaning as the color —
                            colour alone is invisible to a colour-blind golfer
                            and weak in sunlight on a phone. */}
                        <Text
                          style={{ color: toneColor(tone, theme), fontWeight: '700', marginTop: spacing[1] }}
                          accessibilityLabel={
                            `Current bid ${fmt(item.currentHighBidCents)}`
                            + (tone === 'winning' ? ', you are winning'
                              : tone === 'outbid' ? ', you have been outbid' : '')
                          }
                        >
                          Current: {fmt(item.currentHighBidCents)}
                          {tone === 'winning' ? ' · Winning' : tone === 'outbid' ? ' · Outbid' : ''}
                        </Text>
                        {mine && (
                          <Text style={{ color: theme.mutedText, fontSize: fontSize.xs, marginTop: spacing[0.5] }}>
                            {/* Only a Silent bid is a ceiling; calling a called-out
                                Live bid a "maximum" would be wrong. */}
                            {usesProxyBidding(item.auctionType) ? 'Your Max Bid' : 'Your Bid'}
                            : {fmt(mine.amountCents)}
                          </Text>
                        )}
                        <Text style={{ color: theme.mutedText, fontSize: fontSize.xs, marginTop: spacing[0.5] }}>
                          min increment: {fmt(item.bidIncrementCents)}
                        </Text>
                      </>
                    )}
                  </View>
                </View>
              </Pressable>
            );
          }}
          ListEmptyComponent={
            <Text style={{ textAlign: 'center', color: theme.mutedText, marginTop: spacing[10] }}>
              No open auction items.
            </Text>
          }
        />
      )}

      {/* Live tab */}
      {tab === 'live' && (
        <ScrollView contentContainerStyle={{ padding: spacing[4] }}>
          {liveSession?.isActive && currentLiveItem ? (
            <View>
              <Heading level={2} style={[styles.sectionTitle, { color: theme.colors.primary }]}>
                Now: {currentLiveItem.title}
              </Heading>
              <Text style={{ color: '#555', marginBottom: spacing[3] }}>{currentLiveItem.description}</Text>
              <View style={[styles.card, { backgroundColor: theme.colors.surface }]}>
                <Text style={{ fontSize: fontSize.sm, color: theme.mutedText }}>Called Amount</Text>
                <Text style={{ fontSize: 36, fontWeight: '900', color: theme.statusText.success }}>
                  {fmt(liveSession.currentCalledAmountCents)}
                </Text>
              </View>

              {/* Raise Hand — soft "I'm Bidding" signal */}
              <Pressable
                style={[
                  styles.raiseHandBtn,
                  // successText, not success: the white label needs 4.5:1 (5.0 here; 2.9 on success).
                  handRaised.message && { backgroundColor: status.successText },
                  raisingHand && { opacity: 0.6 },
                ]}
                onPress={handleRaiseHand}
                disabled={raisingHand}
                // The spoken name starts with the visible words, so voice
                // control ("tap I'm bidding") finds it; the hint says what it does.
                accessibilityLabel={handRaised.message ? 'Hand raised' : "I'm bidding"}
                accessibilityHint="Lets the auctioneer see you're bidding"
                accessibilityRole="button"
              >
                {raisingHand
                  ? <ActivityIndicator color="#fff" size="small" />
                  : <Text style={styles.raiseHandText}>
                      {handRaised.message ? '✓ Hand Raised!' : '🙋 I\'m Bidding'}
                    </Text>}
              </Pressable>
              <LiveRegion message={handRaised.message}>
                {handRaised.message && (
                  <Text style={[styles.raiseHandNote, { color: theme.statusText.success }]}>{handRaised.message}</Text>
                )}
              </LiveRegion>

              <Heading level={2} style={[styles.sectionTitle, { color: theme.colors.primary, marginTop: spacing[4] }]}>
                Pledge / Bid on this item
              </Heading>
              {/* Labels the field below for TalkBack, which ignores a text
                  field's own accessibilityLabel and reads its placeholder. */}
              <Text style={styles.bidLabel} nativeID="live-bid-label"
                accessibilityLabel={`Bid amount, minimum ${fmt(minimumBidCents(currentLiveItem))}`}>
                Min bid: {fmt(minimumBidCents(currentLiveItem))}
              </Text>
              <View style={styles.bidRow}>
                <MoneyInput accessibilityLabel="Bid amount" accessibilityLabelledBy="live-bid-label"
                  style={[styles.bidInput, { borderColor: theme.colors.accent }]}
                  value={bidAmt}
                  onChangeText={t => { setBidAmt(t); setBidError(null); }}
                  placeholder="$0.00"
                  placeholderTextColor={neutral.placeholder}
                />
                {/* Same gate as the silent-auction modal — this button used to be
                    ungated entirely, so a cardless golfer's live bid was accepted
                    locally and then rejected by the server. */}
                <Pressable accessibilityRole="button" accessibilityLabel="Bid"
                  style={[styles.bidBtn, { backgroundColor: cardRequired ? neutral.greyFill : theme.colors.primary }]}
                  onPress={() => handleBid(currentLiveItem)}
                  disabled={bidding || cardRequired}
                >
                  {bidding ? <ActivityIndicator color={cardRequired ? '#fff' : theme.buttonLabel} size="small" /> : <Text style={[styles.bidBtnText, { color: cardRequired ? '#fff' : theme.buttonLabel }]}>Bid</Text>}
                </Pressable>
              </View>
              <LiveRegion message={bidError}>
                {bidError && <Text style={[styles.bidError, { color: theme.statusText.danger }]}>{bidError}</Text>}
              </LiveRegion>
            </View>
          ) : (
            <View style={styles.center}>
              <Text style={{ color: theme.mutedText, fontSize: fontSize.lg }}>
                {liveSession?.isActive
                  ? 'Waiting for the host to call the next item…'
                  : 'No live auction is active right now.'}
              </Text>
            </View>
          )}
        </ScrollView>
      )}

      {/* My Bids tab */}
      {tab === 'history' && (
        <FlatList
          data={history}
          ListHeaderComponent={historyError ? (
            <View style={[styles.errorBanner, { marginBottom: spacing[3] }]}>
              <Text style={[styles.errorBannerText, { color: theme.statusText.danger }]}>
                Could not refresh your bids. Showing the last ones we loaded.
              </Text>
            </View>
          ) : undefined}
          keyExtractor={i => `${i.auctionItemId}-${i.placedAt}`}
          contentContainerStyle={{ padding: spacing[4], paddingBottom: spacing[10] }}
          renderItem={({ item }) => (
            <View style={[styles.card, { backgroundColor: theme.colors.surface }]}>
              <Heading level={3} style={[styles.itemTitle, { color: theme.colors.primary }]}>{item.itemTitle}</Heading>
              <Text style={{ color: '#555', fontSize: fontSize.sm }}>
                {/* "max" matters here: on a proxy item this row is the ceiling
                    the golfer set, not what the item is going for. */}
                {usesProxyBidding(item.auctionType) ? 'max ' : ''}{fmt(item.amountCents)} · {item.status}
              </Text>
              <Text style={{ color: theme.mutedText, fontSize: fontSize.xxs, marginTop: spacing[0.5] }}>
                {formatDateTime(item.placedAt)}
              </Text>
            </View>
          )}
          ListEmptyComponent={
            <Text style={{ textAlign: 'center', color: theme.mutedText, marginTop: spacing[10] }}>
              You haven't placed any bids yet.
            </Text>
          }
        />
      )}

      {/* Full-screen photo viewer — opened from a list thumbnail. A second
          instance is nested inside the bid modal (iOS shows only one native
          sibling modal at a time, but a modal-in-modal works), so this one
          only renders while the bid modal is closed. */}
      <PhotoViewer
        url={selectedItem === null ? expandedPhotoUrl : null}
        screenWidth={screenWidth}
        screenHeight={screenHeight}
        onClose={() => setExpandedPhotoUrl(null)}
      />

      {/* Bid modal */}
      <Modal
        visible={selectedItem !== null}
        // Reduce Motion: fade in place instead of sliding up (MCAG 4.1.3).
        animationType={reduceMotion ? 'fade' : 'slide'}
        transparent
        // Android Back while typing: put the keyboard away first; only a
        // second Back (keyboard already down) closes the sheet. Closing on the
        // first press threw away the amount the golfer was typing.
        onRequestClose={() => {
          if (Keyboard.isVisible()) { Keyboard.dismiss(); return; }
          setSelectedItem(null); setBidError(null);
        }}
      >
        {/* The sheet sits on the bottom edge, exactly where the keyboard
            opens. RN's Modal asks Android for adjustResize, but with
            edge-to-edge the window no longer shrinks, so the number pad
            covered the amount field and the Bid button. 'padding' on both
            platforms lifts the sheet by however much the keyboard overlaps
            it — and by nothing when the window did resize. */}
        <KeyboardAvoidingView behavior="padding" style={styles.modalOverlay}>
          {/* Bounded height + internal scroll so tall content (photos, denom
              grids) never pushes the bid controls off-screen. */}
          <View style={[styles.modalCard, { backgroundColor: theme.colors.surface, maxHeight: screenHeight * 0.88 }]}>
            {/* Same frame as the themed dialogs: event name on a primary band,
                the item bold on an action chip (on-colors keep it readable). */}
            <View style={[styles.sheetHeader, { backgroundColor: theme.colors.primary }]}>
              <Text style={[styles.sheetEventName, { color: theme.buttonLabel }]} numberOfLines={clamp(1)}>
                {session?.event.name}
              </Text>
            </View>
            {liveSelectedItem && (
              // 'handled': a tap on Bid while the keyboard is up places the
              // bid, instead of only closing the keyboard.
              <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
                <Heading level={2} style={[styles.sheetItemTitle, { backgroundColor: theme.colors.action, color: theme.ctaLabel }]}>
                  {liveSelectedItem.title}
                </Heading>
                {liveSelectedItem.photoUrls.length > 0 && (
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.photoStrip}>
                    {liveSelectedItem.photoUrls.map(url => (
                      <Pressable
                        key={url}
                        onPress={() => setExpandedPhotoUrl(url)}
                        accessibilityRole="button"
                        accessibilityLabel="View photo full screen"
                      >
                        <Image aria-hidden
                          source={{ uri: resolveUrl(url) }}
                          style={styles.modalPhoto}
                          resizeMode="cover"
                        />
                      </Pressable>
                    ))}
                  </ScrollView>
                )}
                <Text style={{ color: '#555', marginBottom: spacing[3] }}>{liveSelectedItem.description}</Text>

                {isDonationItem(liveSelectedItem.auctionType) ? (
                  <>
                    {liveSelectedItem.donationDenominations ? (
                      <View accessibilityRole="radiogroup" style={styles.denomRow}>
                        {liveSelectedItem.donationDenominations.map(d => {
                          const denomValue = centsToMoneyValue(d);
                          return (
                            <Pressable accessibilityRole="radio" aria-checked={bidAmt === denomValue}
                              key={d}
                              onPress={() => setBidAmt(denomValue)}
                              style={[
                                styles.denomBtn,
                                bidAmt === denomValue && { backgroundColor: theme.colors.primary },
                              ]}
                            >
                              <Text style={{ color: bidAmt === denomValue ? theme.buttonLabel : theme.colors.primary, fontWeight: '700' }}>
                                {fmt(d)}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    ) : null}
                    <Text style={styles.bidLabel} nativeID="item-bid-label" accessibilityLabel="Pledge amount">Or enter an amount:</Text>
                  </>
                ) : (
                  <>
                  <Text style={styles.bidLabel}>
                    Current bid: {fmt(liveSelectedItem.currentHighBidCents)}
                    {/* Must be the shared rule, not currentHigh + increment: on
                        an item with no bids yet the server still requires the
                        starting bid, and the naive sum advertised $5 on a $50
                        item — every bid at the quoted figure was rejected. */}
                    {'\n'}Min bid: {fmt(minimumBidCents(liveSelectedItem))}
                    {/* Say it before they type, not after they've lost: on a
                        proxy item the number entered is a ceiling, and the item
                        will sit well below it until someone pushes. */}
                    {usesProxyBidding(liveSelectedItem.auctionType) && (
                      <Text style={{ color: theme.mutedText }}>
                        {'\n'}Enter your maximum — we bid only enough to keep you
                        in front, in {fmt(liveSelectedItem.bidIncrementCents)} steps,
                        and never more than your maximum.
                      </Text>
                    )}
                  </Text>
                  {/* The field's visible name — and TalkBack's, which ignores a
                      text field's own accessibilityLabel and reads its placeholder. */}
                  <Text style={styles.bidLabel} nativeID="item-bid-label">
                    {usesProxyBidding(liveSelectedItem.auctionType) ? 'Your maximum bid:' : 'Your bid:'}
                  </Text>
                  </>
                )}

                <View style={styles.bidRow}>
                  <MoneyInput accessibilityLabelledBy="item-bid-label"
                    accessibilityLabel={isDonationItem(liveSelectedItem.auctionType) ? 'Pledge amount' : 'Bid amount'}
                    style={[styles.bidInput, { borderColor: theme.colors.accent, flex: 1 }]}
                    value={bidAmt}
                    onChangeText={t => { setBidAmt(t); setBidError(null); }}
                    placeholder="$0.00"
                    placeholderTextColor={neutral.placeholder}
                  />
                  <Pressable accessibilityRole="button" accessibilityLabel={isDonationItem(liveSelectedItem.auctionType) ? 'Pledge' : 'Bid'}
                    style={[
                      styles.bidBtn,
                      { backgroundColor: cardRequired ? neutral.greyFill : theme.colors.primary },
                    ]}
                    onPress={() => handleBid(liveSelectedItem)}
                    disabled={bidding || cardRequired}
                  >
                    {bidding
                      ? <ActivityIndicator color={cardRequired ? '#fff' : theme.buttonLabel} size="small" />
                      : <Text style={[styles.bidBtnText, { color: cardRequired ? '#fff' : theme.buttonLabel }]}>
                          {isDonationItem(liveSelectedItem.auctionType) ? 'Pledge' : 'Bid'}
                        </Text>}
                  </Pressable>
                </View>

                <LiveRegion message={bidError}>
                  {bidError && <Text style={[styles.bidError, { color: theme.statusText.danger }]}>{bidError}</Text>}
                </LiveRegion>

                {/* Buy it now (U6): offered until a bid reaches 75% of the
                    price, then the API withdraws it for everyone. */}
                {buyNowOffered(liveSelectedItem) && liveSelectedItem.buyNowPriceCents != null && (
                  <View style={styles.buyNowBox}>
                    <Text style={styles.bidLabel}>
                      Buy it now for {fmt(liveSelectedItem.buyNowPriceCents)} and the bidding ends.
                      <Text style={{ color: theme.mutedText }}>
                        {'\n'}Offered until a bid reaches {fmt(buyNowThresholdCents(liveSelectedItem.buyNowPriceCents))}
                        {liveSelectedItem.auctionType === 'Live' ? ' or the live auction starts' : ''}.
                      </Text>
                    </Text>
                    <Pressable accessibilityRole="button"
                      accessibilityLabel={`Buy it now for ${fmt(liveSelectedItem.buyNowPriceCents)}`}
                      style={[styles.buyNowBtn, { borderColor: theme.colors.primary },
                        cardRequired && { opacity: 0.5 }]}
                      onPress={() => handleBuyNow(liveSelectedItem)}
                      disabled={bidding || cardRequired}
                    >
                      <Text style={[styles.buyNowBtnText, { color: theme.colors.primary }]}>
                        Buy it now for {fmt(liveSelectedItem.buyNowPriceCents)}
                      </Text>
                    </Pressable>
                  </View>
                )}

                <Pressable accessibilityRole="button"
                  style={[styles.cancelBtn]}
                  onPress={() => { setSelectedItem(null); setBidError(null); }}
                >
                  <Text style={{ color: theme.mutedText }}>Cancel</Text>
                </Pressable>

                {/* Nested instance — a modal-in-modal is the only reliable way
                    to layer the viewer above this modal on iOS. */}
                <PhotoViewer
                  url={expandedPhotoUrl}
                  screenWidth={screenWidth}
                  screenHeight={screenHeight}
                  onClose={() => setExpandedPhotoUrl(null)}
                />
              </ScrollView>
            )}
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  center:      { flex: 1, justifyContent: 'center', alignItems: 'center', padding: spacing[6] },
  liveBanner:  { backgroundColor: status.dangerText, paddingVertical: spacing[2], alignItems: 'center' },
  liveBannerText: { color: '#fff', fontWeight: '800', fontSize: fontSize.md },
  tabRow:      { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: '#e0e0e0' },
  tabBtn:      { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: minTouchTarget, paddingVertical: spacing[3], borderBottomWidth: 3, borderBottomColor: 'transparent' },
  tabLabel:    { fontSize: fontSize.sm, fontWeight: '700' },
  card:        { borderRadius: radius.lg, padding: spacing[4], marginBottom: spacing[3], boxShadow: '0px 1px 6px rgba(0, 0, 0, 0.06)', elevation: 2 },
  cardRow:     { flexDirection: 'row', alignItems: 'center', gap: spacing[3] },
  cardBody:    { flex: 1 },
  cardThumb:   { width: 64, height: 64, borderRadius: radius.md, backgroundColor: '#f0f0f0' },
  photoViewerOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.92)' },
  photoViewerScroll:  { flexGrow: 1, justifyContent: 'center', alignItems: 'center', padding: spacing[3], paddingTop: 64, paddingBottom: spacing[6] },
  // On the photo viewer's near-black overlay: #bbb is 9.9:1 there.
  // eslint-disable-next-line gfp-a11y/no-low-contrast-text
  photoViewerHint:    { color: '#bbb', fontSize: fontSize.sm, marginTop: spacing[4] },
  photoViewerClose:   {
    position: 'absolute', top: 40, right: 16, width: 40, height: 40, borderRadius: radius.xxl,
    backgroundColor: 'rgba(255,255,255,0.18)', alignItems: 'center', justifyContent: 'center',
  },
  photoViewerCloseText: { color: '#fff', fontSize: fontSize.xl, fontWeight: '700', lineHeight: 22 },
  photoStrip:  { marginBottom: spacing[3] },
  // Fixed-size gallery tiles (tap to expand) — sizing off screenWidth made
  // these enormous in a desktop-width browser window and pushed the bid
  // controls off-screen.
  modalPhoto:  { width: 168, height: 126, borderRadius: radius.md, marginRight: spacing[2], backgroundColor: '#f0f0f0' },
  itemTitle:   { fontSize: fontSize.lg, fontWeight: '800', marginBottom: spacing[0.5] },
  sectionTitle: { fontSize: fontSize.xl, fontWeight: '800', marginBottom: spacing[2] },
  bidRow:      { flexDirection: 'row', gap: spacing[2], marginTop: spacing[3] },
  bidInput:    { borderWidth: 1.5, borderRadius: radius.md, paddingHorizontal: spacing[4], paddingVertical: spacing[3], fontSize: fontSize.xl },
  bidBtn:      { paddingHorizontal: spacing[5], paddingVertical: spacing[3], borderRadius: radius.md, justifyContent: 'center' },
  bidBtnText:  { color: '#fff', fontWeight: '700', fontSize: fontSize.lg },
  bidLabel:    { color: '#555', fontSize: fontSize.md, marginBottom: spacing[2] },
  bidError:    { fontSize: fontSize.sm, fontWeight: '600', marginTop: spacing[3] },
  denomRow:    { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2], marginBottom: spacing[3] },
  denomBtn:    { paddingHorizontal: spacing[4], paddingVertical: spacing[3], borderRadius: radius.md, borderWidth: 1.5, borderColor: status.success },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  // flexShrink: with the keyboard up the overlay is shorter than maxHeight;
  // the card shrinks and its ScrollView scrolls instead of the top running off.
  modalCard:   { borderTopLeftRadius: radius.xxl, borderTopRightRadius: radius.xxl, padding: spacing[6], paddingBottom: spacing[10], overflow: 'hidden', flexShrink: 1 },
  sheetHeader: { marginTop: -24, marginHorizontal: -24, marginBottom: spacing[4], paddingVertical: spacing[3], paddingHorizontal: spacing[6] },
  sheetEventName: { fontSize: fontSize.sm, fontWeight: '700', letterSpacing: 0.3 },
  sheetItemTitle: {
    alignSelf: 'flex-start', fontSize: fontSize.xl, fontWeight: '800',
    paddingHorizontal: spacing[3], paddingVertical: spacing[1], borderRadius: radius.md, marginBottom: spacing[3], overflow: 'hidden',
  },
  cancelBtn:   { alignItems: 'center', marginTop: spacing[4], paddingVertical: spacing[3] },
  buyNowBox:   { marginTop: spacing[4] },
  buyNowBtn:   {
    borderWidth: 1.5, borderRadius: radius.md, minHeight: minTouchTarget,
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing[4],
  },
  buyNowBtnText: { fontWeight: '700', fontSize: fontSize.md },
  raiseHandBtn: {
    backgroundColor: status.infoText, borderRadius: radius.lg,
    paddingVertical: spacing[4], alignItems: 'center', marginTop: spacing[3],
  },
  raiseHandText: { color: '#fff', fontWeight: '800', fontSize: fontSize.xl },
  raiseHandNote: { fontSize: fontSize.sm, fontWeight: '600', textAlign: 'center', marginTop: spacing[2] },
  errorBanner: { backgroundColor: status.dangerBg, borderLeftWidth: 3, borderLeftColor: status.danger, padding: spacing[3] },
  errorBannerText: { fontSize: fontSize.sm },
  paymentWarning:    { backgroundColor: status.warningBg, borderLeftWidth: 3, borderLeftColor: status.warning, padding: spacing[3] },
  paymentWarningRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing[2] },
  paymentWarningText: { fontSize: fontSize.sm, flex: 1 },
  paymentWarningLink: { fontSize: fontSize.sm, fontWeight: '700' },
  // Green, not amber: winning is good news, and it must not read as another warning.
  wonBanner:     { backgroundColor: status.successBg, borderLeftWidth: 3, borderLeftColor: status.success, padding: spacing[3] },
  wonBannerText: { color: '#065f46', fontSize: fontSize.sm, fontWeight: '600', flex: 1 },
  wonBannerLink: { fontSize: fontSize.sm, fontWeight: '700' },
  checkInCode:         { alignSelf: 'auto', marginHorizontal: spacing[4], marginTop: spacing[3] },
  checkedInNotice:     { backgroundColor: '#eafaf1', borderLeftWidth: 3, borderLeftColor: status.success, padding: spacing[3] },
  checkedInNoticeText: { fontSize: fontSize.sm },
});
