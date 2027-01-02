using Stripe;

namespace GolfFundraiserPro.Api.Features.Payments;

/// <summary>
/// The one way to Stripe. Services take this instead of building Stripe's own
/// classes, so tests can answer for Stripe (TG5) and the key is never set on
/// Stripe's global configuration.
///
/// Every failure comes out as a StripeException: a refusal, a missing key, and
/// (see <see cref="ReachableOrStripeException"/>) a Stripe that can't be
/// reached. Callers need one catch.
/// </summary>
public sealed class StripeApi
{
    private readonly IStripeClient _client;

    public StripeApi(IConfiguration config, IHttpClient? http = null)
    {
        var key = config["STRIPE_SECRET_KEY"];
        // Long enough for a slow bank, short enough for a person at a desk.
        // Stripe's library resends with the same idempotency key, so its retry
        // can't charge twice.
        _client = new StripeClient(
            apiKey: string.IsNullOrWhiteSpace(key) ? null : key.Trim(),
            httpClient: new ReachableOrStripeException(
                http ?? new SystemNetHttpClient(new HttpClient { Timeout = TimeSpan.FromSeconds(30) }, maxNetworkRetries: 1)));
    }

    public PaymentIntentService PaymentIntents => new(_client);
    public SetupIntentService   SetupIntents   => new(_client);
    public PaymentMethodService PaymentMethods => new(_client);
    public CustomerService      Customers      => new(_client);

    /// <summary>
    /// Stripe's library lets a dropped connection or a timeout through as an
    /// HttpRequestException or a cancellation, which no caller caught.
    /// </summary>
    private sealed class ReachableOrStripeException(IHttpClient inner) : IHttpClient
    {
        public Task<StripeResponse> MakeRequestAsync(StripeRequest request, CancellationToken ct = default) =>
            Guard(() => inner.MakeRequestAsync(request, ct), ct);

        public Task<StripeStreamedResponse> MakeStreamingRequestAsync(StripeRequest request, CancellationToken ct = default) =>
            Guard(() => inner.MakeStreamingRequestAsync(request, ct), ct);

        private static async Task<T> Guard<T>(Func<Task<T>> send, CancellationToken ct)
        {
            try { return await send(); }
            catch (Exception ex) when (ex is HttpRequestException
                || (ex is OperationCanceledException && !ct.IsCancellationRequested))
            {
                throw new StripeException("Stripe could not be reached.", ex);
            }
        }
    }
}
