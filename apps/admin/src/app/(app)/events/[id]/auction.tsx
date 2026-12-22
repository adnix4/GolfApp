import { useState, useRef } from 'react';
import {
  View, Text, Pressable, StyleSheet, FlatList, TextInput,
  Modal, ScrollView, ActivityIndicator, Image,
} from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useTheme, MoneyInput, useClasses, Heading } from '@gfp/ui';
import { checkNumber, dollarsToCents, formatCentsShort, centsToMoneyValue, formatDateTime, NUMBER_LIMITS, isDonationItem, BUY_NOW_WITHDRAW_PERCENT } from '@gfp/shared-types';
import { auctionApi, resolveUrl, type AuctionItem, type CreateAuctionItemPayload } from '@/lib/api';
import { bidIncrementWarning } from '@/lib/auctionSetup';
import { useAuctionItemList } from '@/lib/queries';
import {
  auctionStatusColor, auctionStatusLabel, isAuctionStatusFinal,
  endAuctionCopy, endAuctionResult,
} from '@/lib/auctionEnd';
import {
  isoToPickerValues, pickerValuesToIso, toPickerDate, validatePickerDateTime,
} from '@/lib/dateTime';
import { DateTimePairField } from '@/components/DateTimePairField';
import { confirmAction, alertAction } from '@/lib/confirmAction';
import { fontSize, radius, spacing, status, neutral } from '@gfp/theme';

// An item's auction type is locked once it has bids or leaves the Open state
// (the API enforces this too). Mirror that here so we can warn before saving.
const TYPE_LOCKED_STATUSES = ['Closed', 'Awarded', 'Cancelled', 'Extended'];

const AUCTION_TYPES = ['Silent', 'Live', 'DonationSilent', 'DonationLive'] as const;
const TYPE_LABELS: Record<string, string> = {
  Silent: 'Silent', Live: 'Live', DonationSilent: 'Donation (Silent)', DonationLive: 'Donation (Live)',
};

// ── Form state shape ──────────────────────────────────────────────────────────

interface AuctionForm {
  title:           string;
  description:     string;
  auctionType:     string;
  startingBid:     string;   // dollars
  bidIncrement:    string;   // dollars
  buyNowPrice:     string;   // dollars, empty = none
  closeDate:       string;   // YYYY-MM-DD
  closeTime:       string;   // HH:mm, 24-hour
  fairMarketValue: string;   // dollars
  goal:            string;   // dollars, only for donation types
  displayOrder:    string;
}

function emptyForm(): AuctionForm {
  return {
    title: '', description: '', auctionType: 'Silent',
    startingBid: '', bidIncrement: '$5.00', buyNowPrice: '',
    closeDate: '', closeTime: '',
    fairMarketValue: '', goal: '', displayOrder: '0',
  };
}

function itemToForm(item: AuctionItem): AuctionForm {
  const c = isoToPickerValues(item.closesAt);
  return {
    title:           item.title,
    description:     item.description,
    auctionType:     item.auctionType,
    startingBid:     centsToMoneyValue(item.startingBidCents),
    bidIncrement:    centsToMoneyValue(item.bidIncrementCents),
    buyNowPrice:     centsToMoneyValue(item.buyNowPriceCents),
    closeDate:       c.date,
    closeTime:       c.time,
    fairMarketValue: centsToMoneyValue(item.fairMarketValueCents),
    goal:            centsToMoneyValue(item.goalCents),
    displayOrder:    String(item.displayOrder),
  };
}

// ── Screen ────────────────────────────────────────────────────────────────────

export default function AuctionScreen() {
  const { id: eventId } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const c = useClasses();

  const itemList = useAuctionItemList(eventId);
  const { items, loading, refetch } = itemList;
  const [actionError, setError] = useState<string | null>(null);
  const error = actionError
    ?? (itemList.error ? (itemList.error.message || 'Failed to load auction items.') : null);
  const [showModal, setShowModal] = useState(false);
  const [editItem,  setEditItem]  = useState<AuctionItem | null>(null);
  const [form,      setForm]      = useState<AuctionForm>(emptyForm());
  const [saving,       setSaving]       = useState(false);
  const [modalError,   setModalError]   = useState<string | null>(null);
  const [fieldErrors,  setFieldErrors]  = useState<Record<string, string>>({});
  const [pendingPhotos, setPendingPhotos] = useState<File[]>([]);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [ending,   setEnding]   = useState(false);
  const [endNotice, setEndNotice] = useState<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);

  // After a change the list refetches behind what's on screen; the spinner
  // is only for the first load.
  const load = () => refetch();

  // Ending the auction is irreversible and closes every lot at once, so ask the
  // server what it would do first and put those numbers in the confirm. The
  // preview has no side effects, so a cancelled dialog costs nothing.
  async function handleEndAuction() {
    if (ending) return;
    setEnding(true); setError(null); setEndNotice(null);
    try {
      const preview = await auctionApi.endPreview(eventId);
      const copy    = endAuctionCopy(preview);
      confirmAction(copy.title, copy.message, async () => {
        setEnding(true);
        try {
          const summary = await auctionApi.endAuction(eventId);
          setEndNotice(endAuctionResult(summary));
          await load();
        } catch (e: any) {
          setError(e.message ?? 'Failed to end the auction.');
        } finally {
          setEnding(false);
        }
      }, copy.confirmText, { kind: 'warning', destructive: true });
    } catch (e: any) {
      setError(e.message ?? 'Could not check what ending the auction would do.');
    } finally {
      setEnding(false);
    }
  }

  function openCreate() {
    setEditItem(null);
    setForm(emptyForm());
    setModalError(null);
    setFieldErrors({});
    setPendingPhotos([]);
    setShowModal(true);
  }

  function openEdit(item: AuctionItem) {
    setEditItem(item);
    setForm(itemToForm(item));
    setModalError(null);
    setFieldErrors({});
    setPendingPhotos([]);
    setShowModal(true);
  }

  // Recomputed as the organizer types, so the warning appears and clears with
  // the field rather than waiting for a save that is never going to fail.
  const incrementWarning = bidIncrementWarning(
    dollarsToCents(form.startingBid),
    dollarsToCents(form.bidIncrement),
  );

  // Closes-at applies to silent types only. It's sent only when it changed:
  // the API resets the bid-extension ceiling (OriginalClosesAt) whenever
  // closesAt arrives, and ignores null, so a saved close can't be removed.
  const showsClose = form.auctionType === 'Silent' || form.auctionType === 'DonationSilent';
  // Fund-a-Need takes donations only, so it has no buy-now price (U6c). The
  // API refuses one, and clears any left on an item switched to that type.
  const takesBuyNow = !isDonationItem(form.auctionType);
  const savedClose = isoToPickerValues(editItem?.closesAt);
  const closeChanged = form.closeDate !== savedClose.date || form.closeTime !== savedClose.time;

  function closeErrors(date: string, time: string): Record<string, string> {
    if (savedClose.date && !date) return { closeDate: 'A close time can’t be removed once set; pick a new one instead.' };
    const changed = date !== savedClose.date || time !== savedClose.time;
    const e = validatePickerDateTime(date, time, { label: 'Close', future: changed });
    return { ...(e.date ? { closeDate: e.date } : {}), ...(e.time ? { closeTime: e.time } : {}) };
  }

  function validate(): boolean {
    const errs: Record<string, string> = {};
    if (!form.title.trim()) errs.title = 'Title is required.';
    const bid = dollarsToCents(form.startingBid);
    if (!form.startingBid.trim()) errs.startingBid = 'Starting bid is required.';
    else if (bid <= 0) errs.startingBid = 'Starting bid must be greater than $0.00.';
    // The API refuses a buy-now at or below the opening bid: the first bid would buy it.
    if (takesBuyNow && form.buyNowPrice.trim() && bid > 0 && dollarsToCents(form.buyNowPrice) <= bid) {
      errs.buyNowPrice = 'Buy-now price must be more than the starting bid.';
    }
    const order = checkNumber(form.displayOrder, { label: 'Display order', ...NUMBER_LIMITS.auctionDisplayOrder, integer: true });
    if (order.error) errs.displayOrder = order.error;
    if (showsClose) Object.assign(errs, closeErrors(form.closeDate, form.closeTime));
    setFieldErrors(errs);
    return Object.keys(errs).length === 0;
  }

  async function handleSave() {
    if (!validate()) return;

    // Block (with an explanatory popup) an auction-type change on an item that
    // already has bids or is no longer open — the API rejects it either way.
    if (editItem && form.auctionType !== editItem.auctionType) {
      const locked = editItem.currentHighBidCents > 0
        || TYPE_LOCKED_STATUSES.includes(editItem.status);
      if (locked) {
        alertAction(
          "Can't change the auction type",
          `"${editItem.title}" already has bids or is no longer open, so its auction type can't be changed. ` +
          'To use a different type, cancel this item and add a new one.',
          { kind: 'warning', highlights: [{ text: editItem.title, kind: 'item' }] },
        );
        return;
      }
    }

    setSaving(true);
    setModalError(null);
    try {
      const payload: CreateAuctionItemPayload = {
        title:               form.title.trim(),
        description:         form.description.trim(),
        auctionType:         form.auctionType,
        startingBidCents:    dollarsToCents(form.startingBid),
        bidIncrementCents:   dollarsToCents(form.bidIncrement) || 500,
        fairMarketValueCents: dollarsToCents(form.fairMarketValue),
        displayOrder:        checkNumber(form.displayOrder, { label: 'Display order', ...NUMBER_LIMITS.auctionDisplayOrder, integer: true }).value ?? 0,
        ...(takesBuyNow && form.buyNowPrice.trim() ? { buyNowPriceCents: dollarsToCents(form.buyNowPrice) } : {}),
        ...(form.goal.trim()         ? { goalCents:         dollarsToCents(form.goal)          } : {}),
        ...(showsClose && closeChanged && form.closeDate
          ? { closesAt: pickerValuesToIso(form.closeDate, form.closeTime) }
          : {}),
      };
      let saved: AuctionItem;
      if (editItem) {
        saved = await auctionApi.updateItem(eventId, editItem.id, payload);
      } else {
        saved = await auctionApi.createItem(eventId, payload);
      }
      for (const file of pendingPhotos) {
        saved = await auctionApi.uploadPhoto(eventId, saved.id, file);
      }
      setPendingPhotos([]);
      setShowModal(false);
      await load();
    } catch (e: any) {
      setModalError(e.message ?? 'Failed to save. Check the details and try again.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(item: AuctionItem) {
    confirmAction(
      'Cancel Auction Item',
      `Cancel "${item.title}"? This cannot be undone.`,
      async () => {
        try {
          await auctionApi.deleteItem(eventId, item.id);
          await load();
        } catch (e: any) {
          setError(e.message ?? 'Failed to cancel item. Please try again.');
        }
      },
      'Cancel Item',
      { destructive: true, highlights: [{ text: item.title, kind: 'item' }] },
    );
  }

  async function handlePhotoFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    if (editItem) {
      setUploadingPhoto(true);
      setModalError(null);
      try {
        const updated = await auctionApi.uploadPhoto(eventId, editItem.id, file);
        setEditItem(updated);
      } catch (err: any) {
        setModalError(err.message ?? 'Failed to upload photo.');
      } finally {
        setUploadingPhoto(false);
      }
    } else {
      setPendingPhotos(prev => [...prev, file]);
    }
  }

  async function handlePhotoRemove(url: string) {
    if (!editItem) {
      // For new items, remove from pending local previews (not yet uploaded)
      return;
    }
    const updated = await auctionApi.updateItem(eventId, editItem.id, {
      photoUrls: editItem.photoUrls.filter(u => u !== url),
    });
    setEditItem(updated);
  }

  const fmt = formatCentsShort;

  function field(key: keyof AuctionForm, value: string) {
    setForm(f => ({ ...f, [key]: value }));
    if (fieldErrors[key]) setFieldErrors(p => { const n = { ...p }; delete n[key]; return n; });
  }

  if (loading) return (
    <View style={styles.center}>
      <ActivityIndicator size="large" color={theme.colors.primary} />
    </View>
  );

  return (
    <View style={styles.page}>
      <View style={styles.header}>
        <Heading level={1} style={[styles.title, { color: theme.colors.primary }]}>
          Auction Items ({items.length})
        </Heading>
        <View style={styles.headerActions}>
          {items.some(i => !isAuctionStatusFinal(i.status)) && (
            <Pressable
              style={[styles.btn, styles.endBtn, ending && { opacity: 0.6 }]}
              onPress={handleEndAuction}
              disabled={ending}
              accessibilityRole="button"
            >
              {ending
                ? <ActivityIndicator color="#fff" size="small" />
                : <Text style={styles.btnText}>End Auction</Text>}
            </Pressable>
          )}
          <Pressable accessibilityRole="button" style={[styles.btn, { backgroundColor: theme.colors.primary }]} onPress={openCreate}>
            <Text style={[styles.btnText, { color: theme.buttonLabel }]}>+ Add Item</Text>
          </Pressable>
        </View>
      </View>

      {endNotice && (
        <View style={styles.noticeBox} accessibilityRole="alert">
          <Text style={styles.noticeText}>{endNotice}</Text>
        </View>
      )}

      {error && (
        <View style={c.errorBox}>
          <Text style={c.errorText}>{error}</Text>
          <Pressable accessibilityRole="button" onPress={load} style={{ marginTop: spacing[2] }}>
            <Text style={{ color: theme.actionText, fontSize: fontSize.sm }}>Retry</Text>
          </Pressable>
        </View>
      )}

      <FlatList
        data={items}
        keyExtractor={i => i.id}
        contentContainerStyle={styles.list}
        renderItem={({ item }) => (
          <View style={[styles.card, { backgroundColor: '#fff' }]}>
            <View style={styles.cardRow}>
              {item.photoUrls.length > 0 ? (
                <Image aria-hidden
                  source={{ uri: resolveUrl(item.photoUrls[0]) }}
                  style={styles.listThumb}
                  resizeMode="cover"
                />
              ) : (
                <View style={styles.listThumbPlaceholder}>
                  <Text style={styles.listThumbIcon}>🖼</Text>
                </View>
              )}
              <View style={{ flex: 1 }}>
                <View style={styles.titleRow}>
                  <Heading level={3} style={[styles.itemTitle, { color: theme.colors.primary }]}>{item.title}</Heading>
                  {/* A sold lot and a no-bid lot used to render identically. */}
                  <View style={[styles.statusPill, { backgroundColor: auctionStatusColor(item.status) }]}>
                    <Text style={styles.statusPillText}>{auctionStatusLabel(item.status)}</Text>
                  </View>
                </View>
                <Text style={{ color: theme.mutedText, fontSize: fontSize.xs, marginTop: spacing[0.5] }}>
                  {TYPE_LABELS[item.auctionType] ?? item.auctionType}
                </Text>
                <Text style={{ color: '#555', fontSize: fontSize.sm, marginTop: spacing[1] }}>
                  {item.status === 'Unsold'
                    ? `Starting: ${fmt(item.startingBidCents)} · no bids received`
                    : `Starting: ${fmt(item.startingBidCents)} · High bid: ${fmt(item.currentHighBidCents)}`}
                </Text>
                {item.closesAt && (
                  <Text style={{ color: theme.mutedText, fontSize: fontSize.xs, marginTop: spacing[0.5] }}>
                    Closes: {formatDateTime(item.closesAt)}
                  </Text>
                )}
              </View>
              <View style={styles.cardActions}>
                <Pressable accessibilityRole="button" accessibilityLabel={`Edit ${item.title}`} onPress={() => openEdit(item)} style={[styles.smallBtn, { borderColor: theme.colors.primary }]}>
                  <Text style={{ color: theme.colors.primary, fontSize: fontSize.sm, fontWeight: '600' }}>Edit</Text>
                </Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel={`Cancel ${item.title}`} onPress={() => handleDelete(item)} style={[styles.smallBtn, { borderColor: status.danger, marginTop: spacing[2] }]}>
                  <Text style={{ color: theme.statusText.danger, fontSize: fontSize.sm, fontWeight: '600' }}>Cancel</Text>
                </Pressable>
              </View>
            </View>
          </View>
        )}
        ListEmptyComponent={
          <Text style={{ textAlign: 'center', color: theme.mutedText, marginTop: spacing[10] }}>
            No auction items yet. Tap "+ Add Item" to create one.
          </Text>
        }
      />

      {/* ── Create / Edit Modal ── */}
      <Modal visible={showModal} animationType="slide" onRequestClose={() => setShowModal(false)}>
        <ScrollView contentContainerStyle={styles.modalContent} keyboardShouldPersistTaps="handled">
          <Heading level={2} style={c.modalTitle}>
            {editItem ? 'Edit Auction Item' : 'New Auction Item'}
          </Heading>

          {modalError && (
            <View style={c.errorBox}>
              <Text style={c.errorText}>{modalError}</Text>
            </View>
          )}

          {/* Title */}
          <Text style={styles.label}>Title *</Text>
          <TextInput
            accessibilityLabel="Title"
            style={[c.input, styles.input, fieldErrors.title && styles.inputError]}
            value={form.title}
            onChangeText={v => field('title', v)}
            placeholder="Signed golf bag, spa package, etc."
            placeholderTextColor={neutral.placeholder}
          />
          {fieldErrors.title && <Text style={[styles.fieldError, { color: theme.statusText.danger }]}>{fieldErrors.title}</Text>}

          {/* Description */}
          <Text style={styles.label}>Description</Text>
          <TextInput
            accessibilityLabel="Description"
            style={[c.input, styles.input, { minHeight: 80 }]}
            value={form.description}
            onChangeText={v => field('description', v)}
            placeholder="Describe the item, donor, or condition..."
            placeholderTextColor={neutral.placeholder}
            multiline
          />

          {/* Auction Type */}
          <Text style={styles.label}>Auction Type *</Text>
          <View accessibilityRole="radiogroup" style={styles.typeRow}>
            {AUCTION_TYPES.map(t => (
              <Pressable accessibilityRole="radio" aria-checked={form.auctionType === t}
                key={t}
                onPress={() => field('auctionType', t)}
                style={[styles.typeChip, form.auctionType === t && { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary }]}
              >
                <Text style={{ color: form.auctionType === t ? '#fff' : theme.mutedText, fontSize: fontSize.xs, fontWeight: '600' }}>
                  {TYPE_LABELS[t]}
                </Text>
              </Pressable>
            ))}
          </View>

          {/* Starting Bid */}
          <Text style={styles.label}>Starting Bid ($) *</Text>
          <View style={styles.dollarRow}>
            <MoneyInput accessibilityLabel="Starting bid, dollars"
              style={[c.input, styles.input, styles.dollarInput, fieldErrors.startingBid && styles.inputError]}
              value={form.startingBid}
              onChangeText={v => field('startingBid', v)}
              placeholder="$25.00"
              placeholderTextColor={neutral.placeholder}
            />
          </View>
          {fieldErrors.startingBid && <Text style={[styles.fieldError, { color: theme.statusText.danger }]}>{fieldErrors.startingBid}</Text>}

          {/* Bid Increment (silent/live only) */}
          {(form.auctionType === 'Silent' || form.auctionType === 'Live') && (
            <>
              <Text style={styles.label}>Bid Increment ($)</Text>
              <View style={styles.dollarRow}>
                <MoneyInput accessibilityLabel="Bid increment, dollars"
                  style={[c.input, styles.input, styles.dollarInput]}
                  value={form.bidIncrement}
                  onChangeText={v => field('bidIncrement', v)}
                  placeholder="$5.00"
                  placeholderTextColor={neutral.placeholder}
                />
              </View>
              <Text style={styles.fieldHint}>
                {form.auctionType === 'Silent'
                  ? 'The step the app bids on a golfer\'s behalf, and the least a new bidder must add.'
                  : 'The least a new bidder must add to the current bid.'}
              </Text>
              {/* A warning, not a validation error — the API accepts any
                  increment, and this is the last moment the organizer can
                  reconsider before the lot is live and people are bidding. */}
              {incrementWarning && (
                <Text style={styles.fieldWarning} accessibilityRole="alert">
                  ⚠ {incrementWarning}
                </Text>
              )}
            </>
          )}

          {/* Buy-Now Price — auction lots only; every Fund-a-Need amount is a donation */}
          {takesBuyNow && (
            <>
              <Text style={styles.label}>Buy-Now Price ($) — optional</Text>
              <View style={styles.dollarRow}>
                <MoneyInput accessibilityLabel="Buy-now price, dollars"
                  style={[c.input, styles.input, styles.dollarInput, fieldErrors.buyNowPrice && styles.inputError]}
                  value={form.buyNowPrice}
                  onChangeText={v => field('buyNowPrice', v)}
                  placeholder="Leave blank for no buy-now option"
                  placeholderTextColor={neutral.placeholder}
                />
              </View>
              {fieldErrors.buyNowPrice && <Text style={[styles.fieldError, { color: theme.statusText.danger }]}>{fieldErrors.buyNowPrice}</Text>}
              <Text style={styles.fieldHint}>
                Golfers can buy it at this price until a bid reaches {BUY_NOW_WITHDRAW_PERCENT}% of it; then
                buy-now is withdrawn for everyone. A bid never buys the item on its own.
                {form.auctionType === 'Live' ? ' On a live lot, buy-now also ends when you start the live auction.' : ''}
              </Text>
            </>
          )}

          {/* Closes At — only for silent types */}
          {showsClose && (
            <>
              <Text style={styles.label}>Closes At — optional</Text>
              <DateTimePairField
                label="Close"
                date={form.closeDate}
                time={form.closeTime}
                onChange={({ date, time }) => {
                  setForm(f => ({ ...f, closeDate: date, closeTime: time }));
                  const e = closeErrors(date, time);
                  setFieldErrors(p => {
                    const n = { ...p }; delete n.closeDate; delete n.closeTime;
                    return { ...n, ...e };
                  });
                }}
                errors={{ date: fieldErrors.closeDate, time: fieldErrors.closeTime }}
                min={!savedClose.date || savedClose.date >= toPickerDate(new Date()) ? toPickerDate(new Date()) : undefined}
                disabled={saving}
                clearable={!savedClose.date}
              />
            </>
          )}

          {/* Goal — for donation types */}
          {(form.auctionType === 'DonationSilent' || form.auctionType === 'DonationLive') && (
            <>
              <Text style={styles.label}>Donation Goal ($) — optional</Text>
              <View style={styles.dollarRow}>
                <MoneyInput accessibilityLabel="Donation goal, dollars"
                  style={[c.input, styles.input, styles.dollarInput]}
                  value={form.goal}
                  onChangeText={v => field('goal', v)}
                  placeholder="Leave blank if no target goal"
                  placeholderTextColor={neutral.placeholder}
                />
              </View>
            </>
          )}

          {/* Fair Market Value */}
          <Text style={styles.label}>Fair Market Value ($)</Text>
          <View style={styles.dollarRow}>
            <MoneyInput accessibilityLabel="Fair market value, dollars"
              style={[c.input, styles.input, styles.dollarInput]}
              value={form.fairMarketValue}
              onChangeText={v => field('fairMarketValue', v)}
              placeholder="$0.00"
              placeholderTextColor={neutral.placeholder}
            />
          </View>

          {/* Display Order */}
          <Text style={styles.label}>Display Order</Text>
          <TextInput
            accessibilityLabel="Display Order"
            style={[c.input, styles.input, fieldErrors.displayOrder && styles.inputError]}
            value={form.displayOrder}
            onChangeText={v => field('displayOrder', v.replace(/[^0-9]/g, ''))}
            keyboardType="number-pad"
            placeholder="0 = first"
            placeholderTextColor={neutral.placeholder}
          />
          {fieldErrors.displayOrder && <Text style={[styles.fieldError, { color: theme.statusText.danger }]}>{fieldErrors.displayOrder}</Text>}

          {/* Photos */}
          <Text style={styles.label}>Photos</Text>
          <Text style={[styles.formatHint, { color: theme.mutedText }]}>
            PNG or JPEG recommended. Uploads are converted to PNG so they render
            on the scorer as well as the web.
          </Text>
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            style={{ display: 'none' }}
            ref={photoInputRef as any}
            onChange={handlePhotoFileChange as any}
          />
          <View style={styles.photoGrid}>
            {(editItem?.photoUrls ?? []).map(url => (
              <View key={url} style={styles.photoThumbWrap}>
                <Image accessibilityLabel="Item photo" source={{ uri: resolveUrl(url) }} style={styles.photoThumb} resizeMode="cover" />
                <Pressable accessibilityRole="button" accessibilityLabel="Remove photo"
                  style={styles.photoRemoveBtn}
                  onPress={() => handlePhotoRemove(url)}
                >
                  <Text style={styles.photoRemoveText}>✕</Text>
                </Pressable>
              </View>
            ))}
            {pendingPhotos.map((f, i) => (
              <View key={i} style={[styles.photoThumbWrap, styles.photoPending]}>
                <Text style={styles.photoPendingText} numberOfLines={2}>{f.name}</Text>
                <Pressable accessibilityRole="button" accessibilityLabel="Remove photo"
                  style={styles.photoRemoveBtn}
                  onPress={() => setPendingPhotos(prev => prev.filter((_, j) => j !== i))}
                >
                  <Text style={styles.photoRemoveText}>✕</Text>
                </Pressable>
              </View>
            ))}
            <Pressable accessibilityRole="button" accessibilityLabel="Add Photo"
              style={[styles.photoAddBtn, { borderColor: theme.colors.accent }]}
              onPress={() => (photoInputRef.current as any)?.click()}
              disabled={uploadingPhoto || saving}
            >
              {uploadingPhoto
                ? <ActivityIndicator size="small" color={theme.colors.accent} />
                : <Text style={[styles.photoAddText, { color: theme.mutedText }]}>+ Add Photo</Text>}
            </Pressable>
          </View>

          <View style={styles.modalBtnRow}>
            <Pressable accessibilityRole="button"
              onPress={() => setShowModal(false)}
              style={[styles.btn, { backgroundColor: neutral.greyFill, flex: 1, marginRight: spacing[2] }]}
            >
              <Text style={styles.btnText}>Cancel</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Save"
              onPress={handleSave}
              disabled={saving}
              style={[styles.btn, { backgroundColor: theme.colors.primary, flex: 1 }, saving && { opacity: 0.6 }]}
            >
              {saving ? <ActivityIndicator color={theme.buttonLabel} /> : <Text style={[styles.btnText, { color: theme.buttonLabel }]}>Save</Text>}
            </Pressable>
          </View>
        </ScrollView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  page:    { flex: 1, backgroundColor: '#f5f5f5' },
  center:  { flex: 1, justifyContent: 'center', alignItems: 'center', gap: spacing[3] },
  header:  { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: spacing[4] },
  title:   { fontSize: fontSize.xl, fontWeight: '800' },
  list:    { paddingHorizontal: spacing[4], paddingBottom: spacing[10] },
  card:    { borderRadius: radius.lg, padding: spacing[4], marginBottom: spacing[3], boxShadow: '0px 2px 4px rgba(0, 0, 0, 0.06)', elevation: 1 },
  cardRow: { flexDirection: 'row', alignItems: 'center', gap: spacing[3] },
  listThumb: { width: 64, height: 64, borderRadius: radius.md },
  listThumbPlaceholder: { width: 64, height: 64, borderRadius: radius.md, backgroundColor: '#f0f0f0', justifyContent: 'center', alignItems: 'center' },
  listThumbIcon: { fontSize: fontSize.title },
  cardActions: { flexDirection: 'column', marginLeft: spacing[3], alignItems: 'flex-end' },
  itemTitle: { fontSize: fontSize.lg, fontWeight: '700' },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing[2], flexWrap: 'wrap' },
  statusPill: { paddingHorizontal: spacing[2], paddingVertical: spacing[0.5], borderRadius: radius.lg },
  statusPillText: { color: '#fff', fontSize: fontSize.xxs, fontWeight: '700' },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: spacing[2] },
  btn:     { paddingHorizontal: spacing[4], paddingVertical: spacing[3], borderRadius: radius.md, alignItems: 'center' },
  btnText: { color: '#fff', fontWeight: '700', fontSize: fontSize.md },
  // Amber, not red: ending the auction is the intended end of the night, not a
  // destructive accident — but it is irreversible, so it should not look like
  // the primary "add another item" action either.
  endBtn:  { backgroundColor: status.warningText },
  noticeBox: {
    backgroundColor: status.successBg, borderRadius: radius.md, padding: spacing[3],
    marginHorizontal: spacing[4], marginBottom: spacing[3],
    borderLeftWidth: 3, borderLeftColor: status.success,
  },
  noticeText: { color: '#065f46', fontSize: fontSize.md },
  smallBtn: { paddingHorizontal: spacing[3], paddingVertical: spacing[2], borderRadius: radius.sm, borderWidth: 1 },
  label:   { fontSize: fontSize.sm, fontWeight: '600', marginTop: spacing[4], marginBottom: spacing[1], color: '#333' },
  input:   { borderColor: '#ddd' },   // over c.input: a neutral border, not the accent
  inputError: { borderColor: status.danger, backgroundColor: status.dangerBg },
  fieldError: { fontSize: fontSize.xs, marginTop: spacing[1] },
  fieldHint:  { color: '#6b7280', fontSize: fontSize.xs, marginTop: spacing[1] },
  // Amber, not red: nothing here blocks the save.
  fieldWarning: {
    color: '#92400e', backgroundColor: '#fffbeb',
    borderLeftWidth: 3, borderLeftColor: status.warning,
    fontSize: fontSize.xs, lineHeight: 17, marginTop: spacing[2],
    paddingVertical: spacing[2], paddingHorizontal: spacing[2], borderRadius: radius.xs,
  },
  typeRow:  { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2], marginBottom: spacing[1] },
  typeChip: { paddingHorizontal: spacing[3], paddingVertical: spacing[2], borderRadius: radius.xxl, borderWidth: 1, borderColor: '#ddd', backgroundColor: '#fafafa' },
  dollarRow:    { flexDirection: 'row', alignItems: 'center', gap: spacing[2] },
  dollarInput:  { flex: 1 },
  modalContent: { padding: spacing[6], paddingBottom: 60 },
  modalBtnRow:  { flexDirection: 'row', marginTop: spacing[8] },
  photoGrid:     { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2], marginTop: spacing[1] },
  formatHint: { fontSize: fontSize.xs, lineHeight: 16, marginBottom: spacing[2] },
  photoThumbWrap: { width: 72, height: 72, borderRadius: radius.md, overflow: 'hidden', position: 'relative' },
  photoThumb:    { width: 72, height: 72 },
  photoPending:  { backgroundColor: '#f0f0f0', justifyContent: 'center', alignItems: 'center', padding: spacing[1] },
  photoPendingText: { fontSize: fontSize.xxs, color: '#555', textAlign: 'center' },
  photoRemoveBtn: {
    position: 'absolute', top: 2, right: 2,
    backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: radius.lg,
    width: 18, height: 18, justifyContent: 'center', alignItems: 'center',
  },
  photoRemoveText: { color: '#fff', fontSize: fontSize.xxs, fontWeight: '800' },
  photoAddBtn:  {
    width: 72, height: 72, borderRadius: radius.md, borderWidth: 1.5, borderStyle: 'dashed',
    justifyContent: 'center', alignItems: 'center',
  },
  photoAddText: { fontSize: fontSize.xs, fontWeight: '700', textAlign: 'center' },
});
