using System.ComponentModel.DataAnnotations;
using Xunit;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Emails;
using WebAPI.Tests.Helpers;
using ValidationException = GolfFundraiserPro.Api.Common.Middleware.ValidationException;

namespace WebAPI.Tests.Services;

/// <summary>
/// The league emails' wording (D25): what the League Emails screen shows,
/// saves, previews and tests, and the built-in wording behind it.
/// </summary>
public class EmailTemplateTests
{
    private const EmailTriggerType Pairings = EmailTriggerType.PairingsReady, Result = EmailTriggerType.RoundResult;

    private static (EmailService Svc, ApplicationDbContext Db, FakeSendGrid Wire, Guid Org, Guid Other) Build()
    {
        var db = InMemoryDbFactory.Create();
        var (org, other) = (Guid.NewGuid(), Guid.NewGuid());
        db.Organizations.Add(new Organization { Id = org, Name = "Boosters & Co", Slug = "boosters",
            LogoUrl = "/uploads/logos/b.png", ThemeJson = """{"primary":"#123456"}""" });
        db.Organizations.Add(new Organization { Id = other, Name = "Other", Slug = "other", ThemeJson = """{"primary":"#ffee88"}""" });
        db.SaveChanges();
        var wire = new FakeSendGrid();
        return (wire.Service(db), db, wire, org, other);
    }

    private static SaveEmailTemplateRequest Save(string subject = "Hi", string message = "Hello", bool active = true) =>
        new() { Subject = subject, Message = message, IsActive = active };

    private static async Task<EmailTemplateResponse> Get(EmailService svc, Guid org, EmailTriggerType trigger) =>
        (await svc.GetTemplatesAsync(org)).Templates.Single(t => t.TriggerType == trigger.ToString());

    [Fact]
    public async Task An_org_that_saved_nothing_sees_the_three_league_emails_in_the_built_in_wording()
    {
        var (svc, _, _, org, _) = Build();

        var all = await svc.GetTemplatesAsync(org);

        Assert.True(all.CanSend);
        Assert.Equal(["PairingsReady", "RoundResult", "HandicapUpdate"], all.Templates.Select(t => t.TriggerType));
        Assert.All(all.Templates, t =>
        {
            Assert.True(t.IsActive);
            Assert.Equal((t.DefaultSubject, t.DefaultMessage), (t.Subject, t.Message));
            Assert.DoesNotContain('\r', t.Message);
        });
    }

    [Theory]
    [MemberData(nameof(Triggers))]
    public async Task Built_in_wording_is_valid_and_leaves_nothing_unfilled(EmailTriggerType trigger)
    {
        var (svc, _, _, org, _) = Build();
        var email = EmailTemplates.Find(trigger)!;

        var preview = await svc.PreviewAsync(org, trigger, new() { Subject = email.DefaultSubject, Message = email.DefaultMessage });

        Assert.DoesNotContain("{{", preview.Subject + preview.Html);
        Assert.InRange(email.DefaultSubject.Length, 1, 200);
        Assert.Contains("Alex", preview.Html);
    }

    public static TheoryData<EmailTriggerType> Triggers => new(EmailTemplates.All.Select(e => e.Trigger));

    [Fact]
    public async Task Saving_twice_keeps_one_template_and_only_for_that_org()
    {
        var (svc, db, _, org, other) = Build();

        await svc.SaveTemplateAsync(org, Pairings, Save("First"));
        var saved = await svc.SaveTemplateAsync(org, Pairings, Save("Two\r\nlines", "One\r\n\r\nTwo\r\n", active: false));

        Assert.Equal(("Two lines", "One\n\nTwo", false), (saved.Subject, saved.Message, saved.IsActive));
        Assert.Equal("Two lines", (await Get(svc, org, Pairings)).Subject);
        Assert.Single(db.EmailTemplates);
        Assert.Equal(EmailTemplates.Find(Pairings)!.DefaultSubject, (await Get(svc, other, Pairings)).Subject);
    }

    [Fact]
    public async Task A_detail_this_email_has_no_value_for_is_refused_by_name()
    {
        var (svc, db, wire, org, _) = Build();
        var draft = Save("Hi {{FRIST_NAME}}", "{{first_name}} {{ LEAGUE_NAME }} {{GROSS_SCORE}}");

        foreach (var attempt in new Func<Task>[]
        {
            () => svc.SaveTemplateAsync(org, Pairings, draft),
            () => svc.PreviewAsync(org, Pairings, draft),
            () => svc.SendTestAsync(org, Pairings, new() { Subject = draft.Subject, Message = draft.Message, ToEmail = "a@example.com" }),
        })
        {
            var ex = await Assert.ThrowsAsync<ValidationException>(attempt);
            Assert.StartsWith("{{FRIST_NAME}} and {{GROSS_SCORE}} can't be filled in", ex.Message);
        }
        Assert.Empty(db.EmailTemplates);
        Assert.Empty(wire.Mails);
    }

    [Fact]
    public async Task An_email_with_fixed_wording_cannot_be_given_a_template_that_would_never_be_used()
    {
        var (svc, db, _, org, _) = Build();
        await Assert.ThrowsAsync<NotFoundException>(() => svc.SaveTemplateAsync(org, EmailTriggerType.Reminder, Save()));
        await Assert.ThrowsAsync<NotFoundException>(() => svc.PreviewAsync(org, EmailTriggerType.Reminder, Save()));
        Assert.Empty(db.EmailTemplates);
    }

    [Theory]
    [InlineData("", "x", false)]
    [InlineData("x", "", false)]
    [InlineData("   ", "x", false)]
    [InlineData("x", "x", true)]
    public void A_subject_and_a_message_are_both_needed(string subject, string message, bool ok)
    {
        var request = Save(subject, message);
        Assert.Equal(ok, Validator.TryValidateObject(request, new ValidationContext(request), [], validateAllProperties: true));
    }

    [Fact]
    public async Task Words_go_in_as_text_inside_the_orgs_logo_and_color()
    {
        var (svc, _, _, org, other) = Build();

        var preview = await svc.PreviewAsync(org, Result, new() { Subject = "Hi {{FIRST_NAME}}", Message = "<script>x</script>\nline two\n\nnext" });

        Assert.Equal("Hi Alex", preview.Subject);
        Assert.Contains("&lt;script&gt;x&lt;/script&gt;<br>line two</p>", preview.Html);
        Assert.Contains(">next</p>", preview.Html);
        Assert.Contains("background:#123456;color:#ffffff", preview.Html);
        Assert.Contains("Boosters &amp; Co", preview.Html);
        Assert.Contains("src=\"http://localhost:5000/uploads/logos/b.png\"", preview.Html);

        var pale = (await svc.PreviewAsync(other, Result, new() { Subject = "x", Message = "x" })).Html;
        Assert.Contains("background:#ffee88;color:#111111", pale);   // white would not be readable
        Assert.DoesNotContain("<img", pale);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("not json")]
    [InlineData("""{"primary":"red;}</style>"}""")]
    [InlineData("""{"primary":7}""")]
    public async Task An_org_with_no_usable_color_gets_the_green_its_admin_shows(string? theme)
    {
        var (svc, db, _, org, _) = Build();
        db.Organizations.Single(o => o.Id == org).ThemeJson = theme;
        db.SaveChanges();
        Assert.Contains("background:#31572c;color:#ffffff", (await svc.PreviewAsync(org, Result, new() { Subject = "x", Message = "x" })).Html);
    }

    [Fact]
    public async Task A_test_sends_the_draft_without_saving_it_and_says_how_it_went()
    {
        var (svc, db, wire, org, _) = Build();
        wire.Refuses.Add("bad@example.com");
        SendTestEmailRequest To(string address) => new() { ToEmail = address, Subject = "Draft {{ROUND_DATE}}", Message = "Hi {{FIRST_NAME}}" };

        Assert.True((await svc.SendTestAsync(org, Result, To("ok@example.com"))).Success);
        var refused = await svc.SendTestAsync(org, Result, To("bad@example.com"));

        Assert.False(refused.Success);
        Assert.DoesNotContain("SendGrid", refused.Message);
        Assert.Equal("[Test] Draft May 11, 2027", Assert.Single(wire.Mails).Subject);
        Assert.Empty(db.EmailTemplates);
    }

    [Fact]
    public async Task Without_an_email_provider_nothing_is_prepared_and_the_screen_is_told()
    {
        var (_, db, wire, org, _) = Build();
        var svc = wire.Service(db, apiKey: "");

        Assert.False((await svc.GetTemplatesAsync(org)).CanSend);
        Assert.Null(await svc.PrepareAsync(org, Result));
        var test = await svc.SendTestAsync(org, Result, new() { ToEmail = "a@example.com", Subject = "x", Message = "x" });
        Assert.False(test.Success);
        Assert.Contains("isn't switched on", test.Message);
        Assert.Empty(wire.Mails);
    }

    [Fact]
    public void Details_are_filled_in_once_in_any_case()
    {
        var text = EmailTemplates.Fill("{{FIRST_NAME}} {{ first_name }} at {{LEAGUE_NAME}} {{NOPE}}",
            new Dictionary<string, string> { ["FIRST_NAME"] = "{{LEAGUE_NAME}}", ["LEAGUE_NAME"] = "Tuesday" });

        Assert.Equal("{{LEAGUE_NAME}} {{LEAGUE_NAME}} at Tuesday {{NOPE}}", text);
    }
}
