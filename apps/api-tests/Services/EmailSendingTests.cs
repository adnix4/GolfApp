using Microsoft.Extensions.Logging.Abstractions;
using Xunit;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.EmailBuilder;
using GolfFundraiserPro.Api.Features.Emails;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests.Services;

/// <summary>
/// What is really handed to SendGrid (TG8): from stored templates
/// (EmailService) and from the email builder screen (EmailBuilderService).
/// </summary>
public class EmailSendingTests
{
    private static readonly Dictionary<string, string> Ava = new() { ["FIRST_NAME"] = "Ava <b>& Co</b>" };

    [Fact]
    public async Task A_template_goes_out_from_the_configured_sender_with_names_as_plain_text()
    {
        var db = InMemoryDbFactory.Create();
        var wire = new FakeSendGrid();
        var svc = wire.Service(db);
        var org = Guid.NewGuid();
        await svc.UpsertTemplateAsync(org, new UpsertEmailTemplateRequest
        {
            TriggerType = EmailTriggerType.RoundResult, Subject = "Hi {{FIRST_NAME}}",
            HtmlBody = "<p>{{FIRST_NAME}}</p>", IsActive = true,
        });

        await svc.SendAsync(org, EmailTriggerType.RoundResult, "ava@example.com", "Ava", Ava);

        var mail = Assert.Single(wire.Mails);
        Assert.Equal(("ava@example.com", "events@club.example", "Club Events", "Bearer SG.test"),
            (mail.To, mail.From, mail.FromName, mail.Auth));
        Assert.Equal("Hi Ava <b>& Co</b>", mail.Subject);                          // a subject is not HTML
        Assert.Equal("<p>Ava &lt;b&gt;&amp; Co&lt;/b&gt;</p>", mail.Html);         // a body is
    }

    [Fact]
    public async Task A_refusal_by_SendGrid_is_an_error_and_a_test_send_reports_it()
    {
        var wire = new FakeSendGrid { Refuses = { "bad@example.com" } };
        var svc = wire.Service(InMemoryDbFactory.Create());
        var org = Guid.NewGuid();
        await svc.UpsertTemplateAsync(org, new UpsertEmailTemplateRequest
            { TriggerType = EmailTriggerType.Reminder, Subject = "{{EVENT_NAME}}", HtmlBody = "<p>x</p>", IsActive = true });

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            svc.SendTransactionalAsync("bad@example.com", "Bad", "S", "<p>x</p>"));
        Assert.False((await svc.SendTestAsync(org, new() { ToEmail = "bad@example.com", TriggerType = EmailTriggerType.Reminder })).Success);
        Assert.True((await svc.SendTestAsync(org, new() { ToEmail = "ok@example.com", TriggerType = EmailTriggerType.Reminder })).Success);
        Assert.Equal("Sample Golf Tournament", Assert.Single(wire.Mails).Subject);
    }

    // ── email builder ─────────────────────────────────────────────────────────

    private static (EmailBuilderService Svc, FakeSendGrid Wire, Guid Org, Guid Event) Builder(string? from = "events@club.example")
    {
        var db = InMemoryDbFactory.Create();
        var (org, evt) = (Guid.NewGuid(), Guid.NewGuid());
        db.Organizations.Add(new Organization { Id = org, Name = "Boosters", Slug = "boosters" });
        db.Events.Add(new Event { Id = evt, OrgId = org, Name = "Golf & Give", EventCode = "TESTCODE" });
        db.SaveChanges();
        var wire = new FakeSendGrid();
        return (new EmailBuilderService(db, wire, FakeSendGrid.Config(from), NullLogger<EmailBuilderService>.Instance), wire, org, evt);
    }

    private static readonly SendEmailRequest Ad = new("pat@example.com", "You're invited", "<h1>Golf &amp; Give</h1>");

    [Theory]
    [InlineData("events@club.example", "events@club.example")]
    [InlineData(null, "noreply@golffundraiser.pro")]
    public async Task The_builder_sends_what_was_built_in_the_orgs_name_from_the_configured_sender(string? configured, string from)
    {
        // SendGrid refuses a sender it hasn't verified, so a fixed address fails everywhere else.
        var (svc, wire, org, evt) = Builder(configured);

        await svc.SendEmailAsync(org, evt, Ad, default);

        Assert.Equal(new FakeSendGrid.Mail("pat@example.com", from, "Boosters", "You're invited",
            "<h1>Golf &amp; Give</h1>", "Bearer SG.test"), Assert.Single(wire.Mails));
    }

    [Fact]
    public async Task The_builder_never_sends_for_another_orgs_event_and_reports_a_refusal()
    {
        var (svc, wire, org, evt) = Builder();
        await Assert.ThrowsAsync<NotFoundException>(() => svc.SendEmailAsync(Guid.NewGuid(), evt, Ad, default));

        wire.Refuses.Add(Ad.ToAddress);
        await Assert.ThrowsAsync<InvalidOperationException>(() => svc.SendEmailAsync(org, evt, Ad, default));
        Assert.Empty(wire.Mails);
    }
}
