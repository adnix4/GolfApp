using System.Net;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using SendGrid;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Features.Emails;

namespace WebAPI.Tests.Helpers;

/// <summary>
/// Answers as SendGrid over HTTP and keeps what it was asked to send, so the
/// real code runs up to the wire and nothing is ever sent.
/// </summary>
public sealed class FakeSendGrid : HttpMessageHandler, IHttpClientFactory
{
    public sealed record Mail(string To, string From, string FromName, string Subject, string Html, string? Auth, string? Text = null);

    private readonly List<Mail> _mails = [];
    /// <summary>Addresses SendGrid turns away.</summary>
    public HashSet<string> Refuses { get; } = [];
    public IReadOnlyList<Mail> Mails { get { lock (_mails) return _mails.ToList(); } }

    public HttpClient CreateClient(string name) => new(this, disposeHandler: false);

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        using var doc = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
        var root = doc.RootElement;
        var from = root.GetProperty("from");
        var person = root.GetProperty("personalizations")[0];
        var mail = new Mail(
            person.GetProperty("to")[0].GetProperty("email").GetString()!,
            from.GetProperty("email").GetString()!, from.GetProperty("name").GetString()!,
            // SendGrid's own library puts the subject with the recipient.
            (root.TryGetProperty("subject", out var subject) ? subject : person.GetProperty("subject")).GetString()!,
            Part(root, "text/html")!,
            request.Headers.Authorization?.ToString(), Part(root, "text/plain"));
        if (Refuses.Contains(mail.To))
            return new HttpResponseMessage(HttpStatusCode.BadRequest) { Content = new StringContent("{\"errors\":[]}") };
        lock (_mails) _mails.Add(mail);
        return new HttpResponseMessage(HttpStatusCode.Accepted) { Content = new StringContent("") };
    }

    private static string? Part(JsonElement root, string type) =>
        root.GetProperty("content").EnumerateArray().Where(c => c.GetProperty("type").GetString() == type)
            .Select(c => c.GetProperty("value").GetString()).FirstOrDefault();

    public static IConfiguration Config(string? from = "events@club.example", string apiKey = "SG.test") =>
        new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["SENDGRID_API_KEY"] = apiKey, ["SENDGRID_FROM_EMAIL"] = from, ["SENDGRID_FROM_NAME"] = "Club Events",
        }).Build();

    public EmailService Service(ApplicationDbContext db, string? from = "events@club.example", string apiKey = "SG.test") =>
        new WiredEmailService(db, Config(from, apiKey), this);

    private sealed class WiredEmailService(ApplicationDbContext db, IConfiguration config, FakeSendGrid wire)
        : EmailService(db, config, NullLogger<EmailService>.Instance)
    {
        protected override ISendGridClient CreateClient(string apiKey) =>
            new SendGridClient(wire.CreateClient(""), apiKey);
    }
}
