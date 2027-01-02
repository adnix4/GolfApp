using System.Net;
using System.Text.Json;
using GolfFundraiserPro.Api.Features.Payments;
using Microsoft.Extensions.Configuration;
using Stripe;

namespace WebAPI.Tests.Helpers;

/// <summary>
/// Stands in for Stripe's servers, one layer below the SDK, so the real request
/// building and response parsing run. Like Stripe, it answers a repeated
/// idempotency key with the first result instead of doing the work again.
/// </summary>
public sealed class FakeStripe : IHttpClient
{
    public sealed record Call(string Method, string Path, IReadOnlyDictionary<string, string> Form, string? Key);

    private readonly Dictionary<string, (HttpStatusCode, string)> _byKey = new();
    private readonly Dictionary<string, string> _intents = new();
    private int _seq;

    public List<Call> Calls { get; } = [];
    /// <summary>The charges made on cards, in cents. What the golfers' banks would show.</summary>
    public List<long> Charged { get; } = [];

    /// <summary>What a charge gets: "ok", "declined", "authentication_required" or "processing".</summary>
    public string NextCharge { get; set; } = "ok";
    /// <summary>Nothing reaches Stripe.</summary>
    public bool Down { get; set; }
    /// <summary>Stripe does the work, but its answer never arrives.</summary>
    public bool LoseAnswers { get; set; }
    /// <summary>Runs before each call is answered, to hold it or act in the meantime.</summary>
    public Func<Call, Task>? Before { get; set; }

    public StripeApi Api(string? key = "sk_test_fake") => new(Config(key), this);

    public static IConfiguration Config(string? key = "sk_test_fake") => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?> { ["STRIPE_SECRET_KEY"] = key, ["JWT_SECRET"] = "test-secret" })
        .Build();

    /// <summary>Something already at Stripe, such as an intent the browser has paid.</summary>
    public void Add(string id, object json) => _intents[id] = JsonSerializer.Serialize(json);

    public async Task<StripeResponse> MakeRequestAsync(StripeRequest request, CancellationToken ct = default)
    {
        var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(ct);
        var form = body.Split('&', StringSplitOptions.RemoveEmptyEntries).Select(p => p.Split('=', 2))
            .ToDictionary(p => WebUtility.UrlDecode(p[0]), p => WebUtility.UrlDecode(p[1]));
        request.StripeHeaders.TryGetValue("Idempotency-Key", out var key);
        var call = new Call(request.Method.Method, request.Uri.AbsolutePath, form, key);
        Calls.Add(call);
        if (Before is not null) await Before(call);
        if (Down) throw new HttpRequestException("No such host is known.");

        (HttpStatusCode, string) answer;
        if (key is not null && _byKey.TryGetValue(key, out var earlier)) answer = earlier;
        else
        {
            answer = Answer(call);
            if (key is not null) _byKey[key] = answer;
        }
        if (LoseAnswers) throw new TaskCanceledException("The request timed out.");
        return new StripeResponse(answer.Item1, null, answer.Item2);
    }

    public Task<StripeStreamedResponse> MakeStreamingRequestAsync(StripeRequest request, CancellationToken ct = default) =>
        throw new NotSupportedException();

    private (HttpStatusCode, string) Answer(Call call)
    {
        var last = call.Path.Split('/').Last();
        if (call.Method == "GET")
            return _intents.TryGetValue(last, out var found)
                ? (HttpStatusCode.OK, found)
                : (HttpStatusCode.NotFound, Error("invalid_request_error", "resource_missing", $"No such object: '{last}'", null));

        var id = ++_seq;
        if (last == "cancel")
        {
            var open = call.Path.Split('/')[^2];
            Add(open, new { id = open, @object = "payment_intent", status = "canceled" });
            return (HttpStatusCode.OK, _intents[open]);
        }
        if (call.Path.EndsWith("/customers")) return Ok(new { id = $"cus_{id}", @object = "customer" });
        if (call.Path.EndsWith("/setup_intents")) return Ok(new { id = $"seti_{id}", @object = "setup_intent", client_secret = $"seti_{id}_secret" });

        var amount = call.Form.TryGetValue("amount", out var a) ? long.Parse(a) : 0;
        if (!call.Form.ContainsKey("confirm"))
            return Kept($"pi_{id}", "requires_payment_method", amount, call);

        switch (NextCharge)
        {
            case "declined":
                Kept($"pi_{id}", "requires_payment_method", amount, call);
                return (HttpStatusCode.PaymentRequired, Error("card_error", "card_declined", "Your card was declined.", $"pi_{id}"));
            case "authentication_required":
                Kept($"pi_{id}", "requires_payment_method", amount, call);
                return (HttpStatusCode.PaymentRequired, Error("card_error", "authentication_required",
                    "Your card was declined. This transaction requires authentication.", $"pi_{id}"));
            case "processing":
                return Kept($"pi_{id}", "processing", amount, call);
            default:
                Charged.Add(amount);
                return Kept($"pi_{id}", "succeeded", amount, call);
        }
    }

    /// <summary>An intent that can be read back later, as at Stripe.</summary>
    private (HttpStatusCode, string) Kept(string id, string status, long amount, Call call)
    {
        Add(id, new
        {
            id, @object = "payment_intent", status, amount, client_secret = $"{id}_secret",
            metadata = call.Form.Where(f => f.Key.StartsWith("metadata[")).ToDictionary(f => f.Key[9..^1], f => f.Value),
        });
        return (HttpStatusCode.OK, _intents[id]);
    }

    private static (HttpStatusCode, string) Ok(object o) => (HttpStatusCode.OK, JsonSerializer.Serialize(o));

    private static string Error(string type, string code, string message, string? pi) => JsonSerializer.Serialize(new
    {
        error = new
        {
            type, code, message,
            payment_intent = pi is null ? null : new { id = pi, @object = "payment_intent", status = "requires_payment_method" },
        },
    });
}
