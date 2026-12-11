using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Common.Validation;
using GolfFundraiserPro.Api.Features.Scores;
using GolfFundraiserPro.Api.Features.Teams;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Abstractions;
using Microsoft.AspNetCore.Mvc.ModelBinding;
using Microsoft.AspNetCore.Routing;
using Xunit;

namespace WebAPI.Tests.Validators;

/// <summary>
/// A rejected field answers { error, code: VALIDATION_ERROR, details } so the
/// apps show the reason (TestingToDoList TT13). Before, ASP.NET's
/// ValidationProblemDetails carried no code and the apps fell back to "Some
/// entries are invalid".
/// </summary>
public class ValidationErrorResponseTests
{
    private static ErrorResponse Run(Type? bodyType, Action<ModelStateDictionary> fill)
    {
        var state = new ModelStateDictionary();
        fill(state);
        var descriptor = new ActionDescriptor
        {
            Parameters = bodyType is null ? [] :
            [
                new ParameterDescriptor
                {
                    Name = "request", ParameterType = bodyType,
                    BindingInfo = new BindingInfo { BindingSource = BindingSource.Body },
                },
            ],
        };
        var context = new ActionContext(new DefaultHttpContext(), new RouteData(), descriptor, state);
        var result = Assert.IsType<BadRequestObjectResult>(ValidationErrorResponse.Create(context));
        return Assert.IsType<ErrorResponse>(result.Value);
    }

    private static Dictionary<string, List<string>> Details(ErrorResponse r) =>
        Assert.IsType<Dictionary<string, List<string>>>(r.Details);

    [Fact]
    public void A_range_failure_keeps_its_message_and_the_validation_code()
    {
        var r = Run(typeof(SubmitScoreRequest), s =>
            s.AddModelError("GrossScore", "Gross score must be between 1 and 160."));

        Assert.Equal("VALIDATION_ERROR", r.Code);
        Assert.Equal("Gross score must be between 1 and 160.", r.Error);
        Assert.Equal(["Gross score must be between 1 and 160."], Details(r)["grossScore"]);
    }

    [Fact]
    public void Text_where_a_number_belongs_names_the_field_and_the_type()
    {
        // What System.Text.Json reports for { "holeNumber": "seven" }.
        var r = Run(typeof(SubmitScoreRequest), s =>
        {
            s.AddModelError("request", "The request field is required.");
            s.AddModelError("$.holeNumber",
                "The JSON value could not be converted to System.Int16. Path: $.holeNumber | LineNumber: 0 | BytePositionInLine: 22.");
        });

        Assert.Equal("Hole number must be a whole number within the allowed range.", r.Error);
        Assert.DoesNotContain("System.Int16", r.Error);
        Assert.False(Details(r).ContainsKey("request"));
    }

    [Fact]
    public void A_nested_list_field_is_followed_through_the_request_type()
    {
        var r = Run(typeof(RegisterTeamRequest), s =>
            s.AddModelError("$.players[1].handicapIndex", "The JSON value could not be converted to System.Nullable`1[System.Double]."));

        Assert.Equal("Handicap index must be a number.", r.Error);
        Assert.True(Details(r).ContainsKey("players[1].handicapIndex"));
    }

    [Fact]
    public void A_bad_enum_lists_the_allowed_values()
    {
        var r = Run(typeof(GolfFundraiserPro.Api.Features.Events.CreateEventRequest), s =>
            s.AddModelError("$.format", "The JSON value could not be converted to EventFormat."));
        Assert.StartsWith("Format must be one of: Scramble", r.Error);
    }

    [Fact]
    public void Several_fields_are_all_reported()
    {
        var r = Run(typeof(SubmitScoreRequest), s =>
        {
            s.AddModelError("HoleNumber", "Hole number must be between 1 and 18.");
            s.AddModelError("Putts", "Putts must be between 0 and 40.");
        });
        // ModelState is a prefix tree, so its order isn't the order errors were added.
        Assert.Contains("Hole number must be between 1 and 18.", r.Error);
        Assert.Contains("Putts must be between 0 and 40.", r.Error);
        Assert.Equal(2, Details(r).Count);
    }

    [Fact]
    public void A_body_that_is_not_json_says_so_once()
    {
        var r = Run(typeof(SubmitScoreRequest), s =>
        {
            s.AddModelError("request", "The request field is required.");
            s.AddModelError("$", "'h' is an invalid start of a value. Path: $ | LineNumber: 0.");
        });
        Assert.Equal("The request could not be read.", r.Error);
    }

    [Fact]
    public void A_missing_required_query_value_is_still_reported()
    {
        // The "field is required" noise is dropped only when a body failed to parse.
        var r = Run(null, s => s.AddModelError("token", "The token field is required."));
        Assert.Equal("The token field is required.", r.Error);
    }

    [Fact]
    public void Query_value_failures_use_the_parameter_name()
    {
        var r = Run(null, s => s.AddModelError("maxPerGroup", "Group size must be between 1 and 5 golfers."));
        Assert.Equal("Group size must be between 1 and 5 golfers.", r.Error);
        Assert.True(Details(r).ContainsKey("maxPerGroup"));
    }

    [Theory]
    [InlineData("grossScore", "Gross score")]
    [InlineData("TeeIntervalMinutes", "Tee interval minutes")]
    [InlineData("x", "X")]
    public void Field_names_read_as_words(string name, string expected) =>
        Assert.Equal(expected, ValidationErrorResponse.Humanize(name));
}
