import { describe, it, expect } from 'vitest';
import { buildBidConfirmation, buildBuyNowConfirmation } from '../auctionRules';
import { formatCentsShort } from '../money';
import quotes from '../bidQuoteCases.json';

// U7(m): the confirmation states money the server bills. The same cases drive
// scripts/e2e-clean.js against a real API, which asserts each `chargeCents` on
// the golfer's checkout — so the copy here and the billing there move together.

type QuoteCase = (typeof quotes.cases)[number] & { buyNowOfferCents?: number; withdrawsBuyNow?: boolean };

const prompt = (c: QuoteCase) => {
  const item = {
    title:             `Lot ${c.id}`,
    auctionType:       c.lot.auctionType,
    bidIncrementCents: c.lot.bidIncrementCents,
    buyNowPriceCents:  c.lot.buyNowPriceCents,
  };
  return c.action === 'buy-now'
    ? buildBuyNowConfirmation({ title: item.title, buyNowPriceCents: c.lot.buyNowPriceCents! })
    : buildBidConfirmation(item, c.amountCents);
};

describe('bid confirmation quotes (shared with the e2e billing check)', () => {
  it.each(quotes.cases as QuoteCase[])('$id: quotes what the server bills', c => {
    const p = prompt(c);
    expect(p.title).toBe(c.title);
    expect(p.message).toContain(formatCentsShort(c.quotedCents));

    // The buy-now offer inside a last-chance prompt is the posted price.
    if (c.buyNowOfferCents != null) {
      expect(p.buyNow?.priceCents).toBe(c.buyNowOfferCents);
    }

    // The case file itself must say what the copy promises.
    if (c.quoteKind === 'exact') expect(c.chargeCents).toBe(c.quotedCents);
    else expect(c.chargeCents).toBeLessThanOrEqual(c.quotedCents);
  });

  it('covers every way the dialog quotes money', () => {
    const titles = new Set(quotes.cases.map(c => c.title));
    for (const t of ['Confirm your bid', 'Confirm your maximum', 'Confirm your pledge',
                     'Last chance to buy it now', 'Buy it now?']) {
      expect(titles).toContain(t);
    }
  });
});
