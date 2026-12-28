using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Emails;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests.Services;

/// <summary>
/// Stored email templates: one per org and trigger, never visible to another
/// org (T4). No provider key is configured, so nothing here can send: an
/// attempt fails with "SENDGRID_API_KEY not configured", which is how the
/// SendAsync tests tell "skipped" from "tried".
/// </summary>
public class EmailTemplateTests
{
    private static (EmailService Svc, ApplicationDbContext Db) Build()
    {
        var db = InMemoryDbFactory.Create();
        return (new EmailService(db, new ConfigurationBuilder().Build(), NullLogger<EmailService>.Instance), db);
    }

    private static UpsertEmailTemplateRequest Request(
        EmailTriggerType trigger = EmailTriggerType.Reminder, string subject = "Hi", bool active = true) =>
        new() { TriggerType = trigger, Subject = subject, HtmlBody = "<p>Hi</p>", IsActive = active };

    [Fact]
    public async Task Upsert_creates_then_updates_the_same_template()
    {
        var (svc, db) = Build();
        var org = Guid.NewGuid();

        var created = await svc.UpsertTemplateAsync(org, Request(subject: "First"));
        var updated = await svc.UpsertTemplateAsync(org, Request(subject: "Second", active: false));

        Assert.Equal(created.Id, updated.Id);
        var row = Assert.Single(db.EmailTemplates);
        Assert.Equal(("Second", false), (row.Subject, row.IsActive));
    }

    [Fact]
    public async Task Templates_belong_to_one_org()
    {
        var (svc, db) = Build();
        var (mine, other) = (Guid.NewGuid(), Guid.NewGuid());
        await svc.UpsertTemplateAsync(mine,  Request(subject: "Mine"));
        await svc.UpsertTemplateAsync(mine,  Request(EmailTriggerType.ThankYou));
        await svc.UpsertTemplateAsync(other, Request(subject: "Theirs"));

        Assert.Equal(2, (await svc.GetAllAsync(mine)).Count);
        Assert.Equal("Mine", (await svc.GetByTriggerAsync(mine, EmailTriggerType.Reminder)).Subject);
        await Assert.ThrowsAsync<NotFoundException>(() => svc.GetByTriggerAsync(other, EmailTriggerType.ThankYou));

        await svc.DeleteTemplateAsync(mine, EmailTriggerType.Reminder);
        Assert.Equal("Theirs", (await svc.GetByTriggerAsync(other, EmailTriggerType.Reminder)).Subject);
        await Assert.ThrowsAsync<NotFoundException>(() => svc.DeleteTemplateAsync(mine, EmailTriggerType.Reminder));
        Assert.Equal(2, db.EmailTemplates.Count());
    }

    [Fact]
    public async Task Send_skips_a_missing_or_inactive_template()
    {
        var (svc, _) = Build();
        var org = Guid.NewGuid();
        Task Send() => svc.SendAsync(org, EmailTriggerType.Reminder, "ava@example.com", "Ava", []);

        await Send();                                                   // no template
        await svc.UpsertTemplateAsync(org, Request(active: false));
        await Send();                                                   // switched off
        await svc.UpsertTemplateAsync(org, Request(active: true));
        var ex = await Assert.ThrowsAsync<InvalidOperationException>(Send);
        Assert.Contains("SENDGRID_API_KEY", ex.Message);
    }

    [Fact]
    public async Task Test_send_reports_failure_instead_of_throwing()
    {
        var (svc, _) = Build();
        var org = Guid.NewGuid();
        var request = new SendTestEmailRequest { ToEmail = "ava@example.com", TriggerType = EmailTriggerType.Reminder };

        await Assert.ThrowsAsync<NotFoundException>(() => svc.SendTestAsync(org, request));

        await svc.UpsertTemplateAsync(org, Request());
        var res = await svc.SendTestAsync(org, request);
        Assert.False(res.Success);
        Assert.Contains("SENDGRID_API_KEY", res.Message);
    }

    [Fact]
    public void Tokens_are_replaced_in_any_case_and_unknown_ones_left_alone()
    {
        var html = EmailService.ApplyTokens(
            "{{FIRST_NAME}} {{first_name}} at {{EVENT_NAME}} {{NOPE}}",
            new() { ["FIRST_NAME"] = "Ava", ["EVENT_NAME"] = "Gala" });

        Assert.Equal("Ava Ava at Gala {{NOPE}}", html);
    }
}
