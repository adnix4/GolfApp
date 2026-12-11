using System.Reflection;
using System.Text.Json;
using System.Text.RegularExpressions;
using GolfFundraiserPro.Api.Common.Middleware;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.Mvc.ModelBinding;

namespace GolfFundraiserPro.Api.Common.Validation;

/// <summary>
/// Turns a failed model-state check (DataAnnotations, FluentValidation, or a
/// body whose JSON doesn't fit the request type) into the API's standard
/// error shape:
///
///   { "error": "Gross score must be between 1 and 12.",
///     "code":  "VALIDATION_ERROR",
///     "details": { "grossScore": ["Gross score must be between 1 and 12."] } }
///
/// Without this, ASP.NET answers with ValidationProblemDetails ({ title,
/// errors }) and no code, and the apps showed "Some entries are invalid"
/// instead of the reason (TestingToDoList TT13). Clients already show
/// <c>error</c> for a 400 VALIDATION_ERROR, so the real message now reaches
/// the person who typed the value.
/// </summary>
public static partial class ValidationErrorResponse
{
    public const string Code = "VALIDATION_ERROR";

    public static IActionResult Create(ActionContext context)
    {
        var bodyType = context.ActionDescriptor.Parameters
            .FirstOrDefault(p => p.BindingInfo?.BindingSource == BindingSource.Body)?.ParameterType;

        // A body that doesn't parse also leaves "The request field is required."
        // on the parameter; the "$…" entry says why, so that line is noise then.
        var unreadableBody = context.ModelState.Keys.Any(k => k.StartsWith('$'));

        var details = new Dictionary<string, List<string>>();
        foreach (var (key, entry) in context.ModelState)
        {
            if (entry.Errors.Count == 0) continue;
            var (field, messages) = Describe(key, entry, bodyType, unreadableBody);
            if (messages.Count == 0) continue;
            if (!details.TryGetValue(field, out var list)) details[field] = list = new List<string>();
            foreach (var m in messages) if (!list.Contains(m)) list.Add(m);
        }

        if (details.Count == 0)
            details["request"] = new List<string> { "The request could not be read." };

        var error = string.Join(" ", details.Values.SelectMany(v => v).Distinct());
        return new BadRequestObjectResult(new ErrorResponse { Error = error, Code = Code, Details = details });
    }

    private static (string field, List<string> messages) Describe(
        string key, ModelStateEntry entry, Type? bodyType, bool unreadableBody)
    {
        // System.Text.Json reports a type mismatch at the JSON path: "$.holeNumber",
        // "$.players[2].email". Its message names .NET types and line numbers,
        // which mean nothing to a golfer, so say what the field needed instead.
        if (key.StartsWith('$'))
        {
            var path = key.TrimStart('$', '.');
            if (path.Length == 0)   // not JSON at all, or the wrong shape at the root
                return ("request", new List<string> { "The request could not be read." });
            var target = bodyType is null ? null : ResolvePath(bodyType, path);
            return (Camel(path), new List<string> { $"{Humanize(LastSegment(path))} {Expected(target)}." });
        }

        var isBodyParameter = bodyType is not null && key.Length > 0 && !key.Contains('.')
            && char.IsLower(key[0]);
        var messages = entry.Errors
            .Select(e => string.IsNullOrWhiteSpace(e.ErrorMessage) ? $"{Humanize(key)} is not valid." : e.ErrorMessage)
            .Where(m => !(unreadableBody && isBodyParameter && m.EndsWith("field is required.")))
            .ToList();
        return (Camel(key.Length == 0 ? "request" : key), messages);
    }

    /// <summary>"must be a whole number" etc. for the property's type.</summary>
    internal static string Expected(Type? t)
    {
        if (t is null) return "has a value of the wrong type";
        t = Nullable.GetUnderlyingType(t) ?? t;
        if (t.IsEnum) return "must be one of: " + string.Join(", ", Enum.GetNames(t));
        if (t == typeof(string)) return "must be text";
        if (t == typeof(bool)) return "must be true or false";
        if (t == typeof(Guid)) return "must be a valid ID";
        if (t == typeof(DateTime) || t == typeof(DateTimeOffset) || t == typeof(DateOnly))
            return "must be a valid date";
        if (t == typeof(TimeOnly) || t == typeof(TimeSpan)) return "must be a valid time";
        return Type.GetTypeCode(t) switch
        {
            TypeCode.Byte or TypeCode.SByte or TypeCode.Int16 or TypeCode.UInt16 or TypeCode.Int32
                or TypeCode.UInt32 or TypeCode.Int64 or TypeCode.UInt64
                => "must be a whole number within the allowed range",
            TypeCode.Decimal or TypeCode.Double or TypeCode.Single => "must be a number",
            _ when t.IsArray || (t != typeof(string) && typeof(System.Collections.IEnumerable).IsAssignableFrom(t))
                => "must be a list",
            _ => "has a value of the wrong type",
        };
    }

    /// <summary>Follows "players[2].email" through the request type.</summary>
    internal static Type? ResolvePath(Type root, string path)
    {
        Type? current = root;
        foreach (var raw in path.Split('.'))
        {
            if (current is null) return null;
            var name = IndexSuffix().Replace(raw, "");
            var indexed = raw.Length != name.Length;
            var prop = current.GetProperty(name,
                BindingFlags.Public | BindingFlags.Instance | BindingFlags.IgnoreCase);
            if (prop is null) return null;
            current = prop.PropertyType;
            if (indexed) current = ElementType(current);
        }
        return current;
    }

    private static Type? ElementType(Type t) =>
        t.IsArray ? t.GetElementType()
        : t.IsGenericType ? t.GetGenericArguments().LastOrDefault()
        : null;

    private static string LastSegment(string path) => IndexSuffix().Replace(path.Split('.').Last(), "");

    /// <summary>"grossScore" / "GrossScore" → "Gross score".</summary>
    internal static string Humanize(string name)
    {
        if (name.Length == 0) return "This value";
        var words = Words().Replace(name, " $1").Trim().ToLowerInvariant();
        return char.ToUpperInvariant(words[0]) + words[1..];
    }

    private static string Camel(string key) =>
        string.Join('.', key.Split('.').Select(s => s.Length == 0 ? s : JsonNamingPolicy.CamelCase.ConvertName(s)));

    [GeneratedRegex(@"\[\d*\]")] private static partial Regex IndexSuffix();
    [GeneratedRegex(@"(?<=[a-z0-9])([A-Z])")] private static partial Regex Words();
}
