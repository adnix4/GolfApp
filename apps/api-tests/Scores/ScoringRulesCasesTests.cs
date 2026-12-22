using System.Text.Json;
using Xunit;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Scores;

namespace WebAPI.Tests.Scores;

/// <summary>
/// U8 scoring options (per-hole cap, Best Ball balls counted). The cases live
/// in packages/shared-types/src/scoringRulesCases.json and the TypeScript copy
/// of the rules runs the same file (scoringRulesCases.test.ts), so the score a
/// phone previews and the score the server stores can't drift apart.
/// </summary>
public class ScoringRulesCasesTests
{
    public sealed record Case(
        string Id, string Format, string MaxHoleScore, string BestBallRule,
        int Hole, int Par, int[] Shots, int[] Capped, int Gross, int TeamPar,
        int[] Counting, int? TypedGross)
    {
        public override string ToString() => Id;
    }

    private static readonly Lazy<List<Case>> All = new(() =>
    {
        // From this source file, not the build output: a build can sit outside the repo.
        var dir = new DirectoryInfo(Path.GetDirectoryName(SourcePath())!);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "packages", "shared-types", "src", "scoringRulesCases.json")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        var json = File.ReadAllText(Path.Combine(dir!.FullName, "packages", "shared-types", "src", "scoringRulesCases.json"));
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.GetProperty("cases")
            .Deserialize<List<Case>>(new JsonSerializerOptions { PropertyNameCaseInsensitive = true })!;
    });

    private static string SourcePath([System.Runtime.CompilerServices.CallerFilePath] string path = "") => path;

    public static TheoryData<string> Ids()
    {
        var data = new TheoryData<string>();
        foreach (var c in All.Value) data.Add(c.Id);
        return data;
    }

    private static readonly Guid[] Golfers = Enumerable.Range(0, 8).Select(_ => Guid.NewGuid()).ToArray();

    private static (ScoringRules Rules, Case C) Load(string id)
    {
        var c = All.Value.Single(x => x.Id == id);
        var config = JsonSerializer.Serialize(new { maxHoleScore = c.MaxHoleScore, bestBallRule = c.BestBallRule });
        return (ScoringRules.For(Enum.Parse<EventFormat>(c.Format), config), c);
    }

    [Theory, MemberData(nameof(Ids))]
    public void Case_matches_the_shared_table(string id)
    {
        var (rules, c) = Load(id);
        var raw = c.Shots.Select((s, i) => (Golfers[i], s)).ToDictionary(x => x.Item1, x => x.s);

        // Stored strokes: the cap is applied on write.
        var json   = JsonSerializer.Serialize(raw.ToDictionary(kv => kv.Key.ToString(), kv => kv.Value));
        var stored = FormatScoring.ParseShots(FormatScoring.NormalizeShotsJson(json, rules, c.Par));
        Assert.Equal(c.Capped, c.Shots.Select((_, i) => stored[Golfers[i]]).ToArray());

        Assert.Equal(c.Gross, FormatScoring.TeamHoleGross(rules, c.Hole, c.Par, stored, (short)(c.TypedGross ?? 0)));
        Assert.Equal(c.TeamPar, FormatScoring.TeamHolePar(rules, c.Hole, stored, c.Par));

        var counting = rules.Format == EventFormat.BestBall
            ? FormatScoring.CountingPlayers(stored, rules.BallsCounted(c.Hole))
            : [];
        Assert.Equal(c.Counting, counting.Select(g => Array.IndexOf(Golfers, g)).Order().ToArray());
    }

    [Fact]
    public void The_table_covers_every_option()
    {
        var cases = All.Value;
        foreach (var cap in Enum.GetNames<MaxHoleScore>())
            Assert.Contains(cases, c => c.MaxHoleScore == cap);
        foreach (var rule in Enum.GetNames<BestBallRule>())
            Assert.Contains(cases, c => c.Format == "BestBall" && c.BestBallRule == rule);
    }

    // ── ScoringRules.For: reading events.config ──────────────────────────────

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("not json")]
    [InlineData("[]")]
    [InlineData("""{"maxHoleScore":"Quadruple","bestBallRule":7}""")]
    public void Missing_or_unreadable_options_are_the_defaults(string? config)
    {
        var rules = ScoringRules.For(EventFormat.BestBall, config);
        Assert.Equal(MaxHoleScore.None, rules.MaxHoleScore);
        Assert.Equal(BestBallRule.One, rules.BestBall);
    }

    [Fact]
    public void Options_are_read_from_the_config_the_api_stores()
    {
        // The shape EventService writes (JsonSerializer + JsonStringEnumConverter on the enums).
        var config = JsonSerializer.Serialize(new GolfFundraiserPro.Api.Features.Events.EventConfigDto
        {
            MaxHoleScore = MaxHoleScore.DoublePar,
            BestBallRule = BestBallRule.OneTwoThree,
        });
        var rules = ScoringRules.For(EventFormat.BestBall, config);
        Assert.Equal(MaxHoleScore.DoublePar, rules.MaxHoleScore);
        Assert.Equal(BestBallRule.OneTwoThree, rules.BestBall);
    }

    [Fact]
    public void Cap_never_exceeds_the_single_ball_limit()
        => Assert.Equal(FormatScoring.MaxGolferHoleStrokes,
            new ScoringRules(EventFormat.Stroke, MaxHoleScore.DoublePar).HoleCap(15));

    [Fact]
    public void Over_cap_golfer_keeps_the_cap_and_loses_the_split()
    {
        var rules = new ScoringRules(EventFormat.Stroke, MaxHoleScore.DoubleBogey);
        var json  = $$$"""{"{{{Golfers[0]}}}":{"drive":1,"approach":5,"putt":3},"{{{Golfers[1]}}}":{"drive":1,"approach":2,"putt":2}}""";
        var shots = FormatScoring.ParseShotDetail(FormatScoring.NormalizeShotsJson(json, rules, par: 4));
        Assert.Equal(new FormatScoring.GolferShots(6, null), shots[Golfers[0]]);
        Assert.Equal(new FormatScoring.ShotBreakdown(1, 2, 2), shots[Golfers[1]].Breakdown);
    }
}
