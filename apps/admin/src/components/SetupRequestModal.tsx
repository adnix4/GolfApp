/**
 * "Have GFP set this up": the organizer describes the event or league, then
 * pays by card (Stripe Elements; the card never reaches our API). Opened on a
 * request still awaiting payment, it goes straight to the payment step.
 *
 * Without card payment (no Stripe keys on the server, or no publishable key
 * here) the request is still sent; the GFP team arranges payment.
 */
import { useEffect, useMemo, useState } from 'react';
import { View, Text, Pressable, StyleSheet, ActivityIndicator } from 'react-native';
import { Elements, PaymentElement, useElements, useStripe } from '@stripe/react-stripe-js';
import { useTheme, useClasses, FormModal } from '@gfp/ui';
import { formatCentsShort } from '@gfp/shared-types';
import { fontSize, radius, spacing } from '@gfp/theme';
import { setupRequestsApi, type SetupKind, type SetupOffer, type SetupRequest } from '@/lib/api';
import { emptySetupForm, setupAskFromForm, type SetupFormState } from '@/lib/setupForm';
import { cardCaptureEnabled, stripePromise } from '@/lib/stripe';
import { friendlyApiError } from '@/lib/errors';
import { SetupDetailsFields } from '@/components/SetupDetailsFields';

type Step =
  | { kind: 'form' }
  | { kind: 'pay'; request: SetupRequest; clientSecret: string }
  | { kind: 'done'; request: SetupRequest; paid: boolean };

interface Props {
  visible: boolean;
  kind: SetupKind;
  offer: SetupOffer;
  /** The server can take card payments (Stripe configured there). */
  cardPaymentAvailable: boolean;
  /** A request awaiting payment to pay for, instead of a new one. */
  payFor?: SetupRequest | null;
  onClose: () => void;
  /** A request was made, paid or withdrawn: refresh the lists. */
  onChanged: () => void;
}

export function SetupRequestModal({ visible, kind, offer, cardPaymentAvailable, payFor, onClose, onChanged }: Props) {
  const theme = useTheme();
  const c     = useClasses();
  const canPayByCard = cardPaymentAvailable && cardCaptureEnabled;
  const noun  = kind === 'Event' ? 'event' : 'league';
  const price = formatCentsShort(payFor?.priceCents ?? offer.priceCents);

  const [step, setStep]   = useState<Step>({ kind: 'form' });
  const [form, setForm]   = useState<SetupFormState>(() => emptySetupForm(kind));
  const [busy, setBusy]   = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Each opening starts fresh; opened on an unpaid request, fetch its payment.
  useEffect(() => {
    if (!visible) return;
    setError(null);
    if (!payFor) { setStep({ kind: 'form' }); setForm(emptySetupForm(kind)); return; }
    let cancelled = false;
    setBusy(true);
    setupRequestsApi.pay(payFor.id)
      .then(r => {
        if (cancelled) return;
        if (r.clientSecret) setStep({ kind: 'pay', request: r.request, clientSecret: r.clientSecret });
        else { setStep({ kind: 'done', request: r.request, paid: r.request.status !== 'AwaitingPayment' }); onChanged(); }
      })
      .catch(e => { if (!cancelled) setError(friendlyApiError(e)); })
      .finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once per opening
  }, [visible, payFor?.id, kind]);

  function set<K extends keyof SetupFormState>(key: K, value: SetupFormState[K]) {
    setForm(prev => ({ ...prev, [key]: value }));
  }

  async function submit() {
    const { ask, error: problem } = setupAskFromForm(kind, form);
    if (!ask) { setError(problem ?? 'Check the form.'); return; }
    setError(null); setBusy(true);
    try {
      const res = await setupRequestsApi.create(ask);
      onChanged();
      if (res.clientSecret && canPayByCard) setStep({ kind: 'pay', request: res.request, clientSecret: res.clientSecret });
      else setStep({ kind: 'done', request: res.request, paid: false });
    } catch (e) {
      setError(friendlyApiError(e));
    } finally {
      setBusy(false);
    }
  }

  const appearance = useMemo(() => ({
    theme: 'stripe' as const,
    variables: { colorPrimary: theme.colors.primary, borderRadius: '8px' },
  }), [theme.colors.primary]);

  if (step.kind === 'done') {
    return (
      <FormModal visible={visible} title={step.paid ? 'Thank you — you’re all set' : 'Request sent'}
        onClose={onClose} onSubmit={onClose} submitLabel="Done" cancelLabel="Close">
        <Text style={[styles.body, { color: theme.colors.primary }]}>
          {step.paid
            ? `We've received your payment for “${step.request.title}”. The GFP team will set up your ${noun} and email you when it's ready.`
            : `We've received your request for “${step.request.title}”. The GFP team will contact you to arrange payment, then set up your ${noun}.`}
        </Text>
        <Text style={[styles.hint, { color: theme.mutedText }]}>
          You can follow it on your {kind === 'Event' ? 'Events' : 'Leagues'} page.
        </Text>
      </FormModal>
    );
  }

  if (step.kind === 'pay') {
    return (
      <FormModal visible={visible} title={`Pay ${price} for your ${noun} setup`}
        onClose={onClose} onSubmit={() => {}} submitLabel="" hideSubmit cancelLabel="Pay later">
        <Text style={[styles.hint, { color: theme.mutedText }]}>
          “{step.request.title}”. You can close this and pay later from your {kind === 'Event' ? 'Events' : 'Leagues'} page.
        </Text>
        {stripePromise && (
          <Elements stripe={stripePromise} options={{ clientSecret: step.clientSecret, appearance }}>
            <CardPayment
              request={step.request} price={price}
              onPaid={paid => { onChanged(); setStep({ kind: 'done', request: paid, paid: true }); }}
            />
          </Elements>
        )}
      </FormModal>
    );
  }

  return (
    <FormModal visible={visible} title={`Have GFP set up your ${noun}`}
      onClose={onClose} onSubmit={submit} loading={busy}
      submitLabel={canPayByCard ? `Continue to payment (${price})` : 'Send request'}
      maxWidth={560}
    >
      {payFor && busy ? (
        <ActivityIndicator style={{ marginVertical: spacing[6] }} color={theme.colors.primary} />
      ) : (
        <>
          <View style={[styles.offer, { borderColor: theme.colors.accent }]}>
            <Text style={[styles.offerPrice, { color: theme.colors.primary }]}>{price}</Text>
            <Text style={[styles.body, { color: theme.colors.primary }]}>
              {offer.description ?? `Tell us what you need and the GFP team will build the ${noun} for you, then email you when it's ready.`}
            </Text>
            {!canPayByCard && (
              <Text style={[styles.hint, { color: theme.mutedText }]}>
                Card payment isn’t available right now. Send the request and we’ll contact you to arrange payment.
              </Text>
            )}
          </View>
          <SetupDetailsFields kind={kind} form={form} onChange={set} />
        </>
      )}
      {!!error && <Text accessibilityRole="alert" style={[c.errorText, styles.error]}>{error}</Text>}
    </FormModal>
  );
}

function CardPayment({ request, price, onPaid }: { request: SetupRequest; price: string; onPaid: (r: SetupRequest) => void }) {
  const stripe   = useStripe();
  const elements = useElements();
  const theme    = useTheme();
  const c        = useClasses();
  const [paying, setPaying] = useState(false);
  const [err, setErr]       = useState<string | null>(null);

  async function pay() {
    if (!stripe || !elements) return;
    setPaying(true); setErr(null);
    const { error, paymentIntent } = await stripe.confirmPayment({
      elements,
      confirmParams: { return_url: window.location.href },
      redirect: 'if_required',
    });
    if (error) { setErr(error.message ?? 'The card was not accepted.'); setPaying(false); return; }
    if (paymentIntent?.status === 'succeeded') {
      try {
        onPaid(await setupRequestsApi.confirmPayment(request.id, paymentIntent.id));
      } catch {
        // Stripe took it; the webhook will record it even if our confirm failed.
        onPaid({ ...request, status: 'Paid', paidVia: 'Card' });
      }
      return;
    }
    setErr('The payment was not completed.');
    setPaying(false);
  }

  return (
    <View style={{ marginTop: spacing[3] }}>
      <PaymentElement />
      {err && <Text accessibilityRole="alert" style={[c.errorText, styles.error]}>{err}</Text>}
      <Pressable accessibilityRole="button" accessibilityLabel={`Pay ${price}`}
        style={[styles.payBtn, { backgroundColor: theme.colors.primary }, (!stripe || paying) && { opacity: 0.6 }]}
        onPress={pay} disabled={!stripe || paying}
      >
        {paying ? <ActivityIndicator color={theme.buttonLabel} size="small" />
                : <Text style={[styles.payText, { color: theme.buttonLabel }]}>Pay {price}</Text>}
      </Pressable>
      <Text style={[styles.secure, { color: theme.mutedText }]}>🔒 Card details go straight to Stripe — they never reach this app.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  offer:      { borderWidth: 1, borderRadius: radius.md, padding: spacing[3], marginBottom: spacing[2] },
  offerPrice: { fontSize: fontSize.xl, fontWeight: '900', marginBottom: spacing[1] },
  body:       { fontSize: fontSize.md, lineHeight: 21 },
  hint:       { fontSize: fontSize.sm, marginTop: spacing[2] },
  error:      { marginTop: spacing[3] },
  payBtn:     { marginTop: spacing[4], paddingVertical: spacing[3], borderRadius: radius.md, alignItems: 'center' },
  payText:    { fontSize: fontSize.md, fontWeight: '800' },
  secure:     { fontSize: fontSize.xxs, textAlign: 'center', marginTop: spacing[3] },
});
