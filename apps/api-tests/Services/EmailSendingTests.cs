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
    private static (EmailService Svc, FakeSendGrid Wire, Guid Org) Templates()
    {
        var db = InMemoryDbFactory.Create();
        var org = Guid.NewGuid();
        db.Organizations.Add(new Organization { Id = org, Name = "Boosters", Slug = "boosters" });
        db.SaveChanges();
        var wire = new FakeSendGrid();
        return (wire.Service(db), wire, org);
    }

    [Fact]
    public async Task A_template_goes_out_from_the_configured_sender_with_names_as_plain_text()
    {
        var (svc, wire, org) = Templates();
        await svc.SaveTemplateAsync(org, EmailTriggerType.RoundResult, new() { Subject = "Hi {{FIRST_NAME}}", Message = "{{FIRST_NAME}}, from {{ORG_NAME}}" });

        var email = await svc.PrepareAsync(org, EmailTriggerType.RoundResult);
        await svc.SendAsync(email!, "ava@example.com", "Ava", new() { ["FIRST_NAME"] = "Ava <b>& Co</b>" });

        var mail = Assert.Single(wire.Mails);
        Assert.Equal(("ava@example.com", "events@club.example", "Club Events", "Bearer SG.test"),
            (mail.To, mail.From, mail.FromName, mail.Auth));
        Assert.Equal("Hi Ava <b>& Co</b>", mail.Subject);                          // a subject is not HTML
        Assert.Equal("Ava <b>& Co</b>, from Boosters", mail.Text);                 // nor is the text part
        Assert.Contains(">Ava &lt;b&gt;&amp; Co&lt;/b&gt;, from Boosters</p>", mail.Html);
    }

    [Fact]
    public async Task A_refusal_by_SendGrid_is_an_error()
    {
        var (svc, wire, org) = Templates();
        wire.Refuses.Add("bad@example.com");
        var email = await svc.PrepareAsync(org, EmailTriggerType.RoundResult);

        await Assert.ThrowsAsync<InvalidOperationException>(() => svc.SendTransactionalAsync("bad@example.com", "Bad", "S", "<p>x</p>"));
        await Assert.ThrowsAsync<InvalidOperationException>(() => svc.SendAsync(email!, "bad@example.com", "Bad", []));
        Assert.Empty(wire.Mails);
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
