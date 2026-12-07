namespace GolfFundraiserPro.Api.Features.Awards;

/// <summary>
/// The player awards an organizer can switch on for an event. Each is computed
/// from scores.player_shots by <see cref="AwardCalculator"/>.
///
/// Scramble only: there a golfer's count means "shots of yours the team
/// used". In own-ball formats the same counts are the golfer's own strokes,
/// so "most putts" would crown the worst putter (problemList AW3).
///
/// Keys are stored in events.awards_config — never rename one.
/// </summary>
public static class AwardCatalog
{
    public const string Mvp            = "mvp";
    public const string BigHitter      = "big_hitter";
    public const string CupWhisperer   = "cup_whisperer";
    public const string GreenMonster   = "green_monster";
    public const string Workhorse      = "workhorse";
    public const string IceVeins       = "ice_veins";
    public const string BirdieMaker    = "birdie_maker";
    public const string SwissArmyKnife = "swiss_army_knife";
    public const string Cheerleader    = "cheerleader";

    /// <summary>Longest name an organizer may give an award.</summary>
    public const int MaxNameLength = 40;

    /// <summary>What an award's metric reads beyond per-golfer totals.</summary>
    public enum Needs
    {
        /// <summary>Per-golfer totals are enough (admin-typed holes count).</summary>
        Totals,
        /// <summary>The phone's drive/approach/putt split; admin-typed holes are skipped.</summary>
        ShotSplit,
        /// <summary>Course pars, plus totals.</summary>
        Pars,
    }

    public sealed record Definition(
        string Key,
        string DefaultName,
        string Description,
        bool   DefaultEnabled,
        Needs  Requires);

    public static readonly IReadOnlyList<Definition> All =
    [
        new(Mvp, "MVP",
            "Biggest share of the team's shots used, weighted by team size so every team competes evenly.",
            true, Needs.Totals),
        new(BigHitter, "Big Hitter",
            "Most drives used.",
            true, Needs.ShotSplit),
        new(CupWhisperer, "Cup Whisperer",
            "Most putts used.",
            true, Needs.ShotSplit),
        new(GreenMonster, "Green Monster",
            "Most approach shots used.",
            true, Needs.ShotSplit),
        new(Workhorse, "Workhorse",
            "Most shots used in total.",
            false, Needs.Totals),
        new(IceVeins, "Ice Veins",
            "Most holes the team one-putted with this golfer's putt.",
            false, Needs.ShotSplit),
        new(BirdieMaker, "Birdie Maker",
            "Most shots used on holes the team birdied or better.",
            false, Needs.Pars),
        new(SwissArmyKnife, "Swiss Army Knife",
            "Most holes where this golfer had a drive, an approach and a putt used.",
            false, Needs.ShotSplit),
        new(Cheerleader, "Cheerleader",
            "Smallest share of the team's shots used, weighted by team size. A good-natured booby prize.",
            false, Needs.Totals),
    ];

    private static readonly Dictionary<string, Definition> ByKey =
        All.ToDictionary(d => d.Key, StringComparer.Ordinal);

    public static Definition? Find(string key) => ByKey.GetValueOrDefault(key);
}
