/**
 * The admin app's Stripe.js, shared by the desk card form (AddCardModal) and
 * the setup-service payment (SetupRequestModal). Card numbers go into
 * Stripe-hosted iframes and never reach our API or this bundle.
 *
 * DOM-only: the admin app is web-only (Metro `expo export --platform web`).
 */
import { loadStripe } from '@stripe/stripe-js';

// The publishable key is safe to expose. With none configured, card entry is
// hidden and callers fall back (cash or check at the desk; payment by
// arrangement for a setup request).
const PUBLISHABLE_KEY = process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? '';

export const cardCaptureEnabled = PUBLISHABLE_KEY !== '';

export const stripePromise = cardCaptureEnabled ? loadStripe(PUBLISHABLE_KEY) : null;
