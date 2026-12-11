using System.Collections;
using System.ComponentModel.DataAnnotations;
using System.Reflection;
using FluentValidation;
using FluentValidation.Validators;
using GolfFundraiserPro.Api.Common.Validation;
using GolfFundraiserPro.Api.Data;
using Microsoft.AspNetCore.Mvc;
using Xunit;
using Xunit.Abstractions;

namespace WebAPI.Tests.Validators;

/// <summary>
/// Every value a caller can send the API must be checked before it is used
/// (TestingToDoList TT13). This walks every controller action, finds each
/// request body and query value, and fails when one of these has no limit:
///   - a number with no lower AND upper bound,
///   - a string with no maximum length,
///   - an enum with no "is a defined value" check (the JSON enum converter
///     accepts integers, so "format": 99 deserializes to an undefined enum).
/// A limit counts if it comes from a DataAnnotations attribute ([Range],
/// [MaxLength], [StringLength], [EnumDataType]) or from the request's
/// FluentValidation validator (InclusiveBetween, GreaterThan + LessThan,
/// MaximumLength / Length, IsInEnum). Nested request types (a list of players
/// inside a team registration) are walked too.
///
/// A field that is deliberately free-form goes in <see cref="Exempt"/> with
/// the reason, so the exemption is reviewed like any other change.
/// </summary>
public class InputBoundsAuditTests(ITestOutputHelper output)
{
    private static readonly Assembly Api = typeof(ApplicationDbContext).Assembly;

    /// <summary>"Type.Property" → why it needs no limit here.</summary>
    private static readonly Dictionary<string, string> Exempt = new()
    {
    };

    [Fact]
    public void Every_request_value_has_a_limit()
    {
        var gaps = FindGaps().ToList();
        foreach (var g in gaps) output.WriteLine(g);
        Assert.True(gaps.Count == 0,
            $"{gaps.Count} request value(s) have no limit:\n  " + string.Join("\n  ", gaps));
    }

    [Fact]
    public void Exemptions_name_real_fields()
    {
        // A renamed or deleted field must not leave a stale exemption behind.
        var all = RequestTypes().SelectMany(t => t.GetProperties().Select(p => $"{t.Name}.{p.Name}"))
            .ToHashSet();
        var stale = Exempt.Keys.Where(k => !all.Contains(k)).ToList();
        Assert.True(stale.Count == 0, "Stale exemptions: " + string.Join(", ", stale));
    }

    // ── discovery ──────────────────────────────────────────────────────────

    private static IEnumerable<MethodInfo> Actions() =>
        Api.GetTypes()
            .Where(t => !t.IsAbstract && typeof(ControllerBase).IsAssignableFrom(t))
            .SelectMany(t => t.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly))
            .Where(m => !m.IsSpecialName);

    private static bool IsBodyLike(ParameterInfo p) =>
        p.GetCustomAttribute<FromBodyAttribute>() is not null
        || p.GetCustomAttribute<FromFormAttribute>() is not null
        || (p.GetCustomAttribute<FromQueryAttribute>() is not null && IsComplex(p.ParameterType));

    private static IEnumerable<Type> RequestTypes()
    {
        var seen = new HashSet<Type>();
        var queue = new Queue<Type>(Actions().SelectMany(a => a.GetParameters())
            .Where(IsBodyLike).Select(p => Unwrap(p.ParameterType)).Where(IsComplex));
        while (queue.TryDequeue(out var t))
        {
            if (!seen.Add(t)) continue;
            yield return t;
            foreach (var p in t.GetProperties(BindingFlags.Public | BindingFlags.Instance))
            {
                var inner = Unwrap(p.PropertyType);
                if (IsComplex(inner)) queue.Enqueue(inner);
            }
        }
    }

    // ── the audit ──────────────────────────────────────────────────────────

    private static IEnumerable<string> FindGaps()
    {
        var validators = ValidatorsByType();

        // Query-string primitives on actions: [FromQuery] int page, string? search, …
        foreach (var a in Actions())
        foreach (var p in a.GetParameters().Where(p =>
                     p.GetCustomAttribute<FromQueryAttribute>() is not null && !IsComplex(p.ParameterType)))
        {
            var kind = Kind(p.ParameterType);
            if (kind is null) continue;
            var key = $"{a.DeclaringType!.Name}.{a.Name}({p.Name})";
            if (Exempt.ContainsKey(key)) continue;
            if (!AttrBounds(p.GetCustomAttributes(), kind))
                yield return $"{key}: query {kind} has no limit";
        }

        foreach (var t in RequestTypes())
        {
            validators.TryGetValue(t, out var v);
            var descriptor = v?.CreateDescriptor();
            foreach (var p in t.GetProperties(BindingFlags.Public | BindingFlags.Instance))
            {
                var key = $"{t.Name}.{p.Name}";
                if (Exempt.ContainsKey(key)) continue;
                var elem = Unwrap(p.PropertyType);
                var kind = Kind(elem);
                var isCollection = elem != Nullable(p.PropertyType);

                if (isCollection && !AttrBounds(p.GetCustomAttributes(), "collection")
                    && !FvBounds(descriptor, p.Name, "collection"))
                    yield return $"{key}: list has no maximum count";

                if (kind is null) continue;
                // Elements of a list are checked by RuleForEach on the same member.
                if (!AttrBounds(p.GetCustomAttributes(), kind) && !FvBounds(descriptor, p.Name, kind))
                    yield return $"{key}: {kind} has no limit";
            }
        }
    }

    /// <summary>number | string | enum | null (Guid, bool, DateTime… need no range).</summary>
    private static string? Kind(Type t)
    {
        t = Nullable(t);
        if (t.IsEnum) return "enum";
        if (t == typeof(string)) return "string";
        return Type.GetTypeCode(t) switch
        {
            TypeCode.Byte or TypeCode.SByte or TypeCode.Int16 or TypeCode.UInt16 or TypeCode.Int32
                or TypeCode.UInt32 or TypeCode.Int64 or TypeCode.UInt64 or TypeCode.Decimal
                or TypeCode.Double or TypeCode.Single => "number",
            _ => null,
        };
    }

    private static bool AttrBounds(IEnumerable<Attribute> attrs, string kind)
    {
        var list = attrs.ToList();
        return kind switch
        {
            "number" => list.Any(a => a is RangeAttribute),
            "string" => list.Any(a => a is MaxLengthAttribute or StringLengthAttribute
                || a is RangeAttribute),   // never on strings today, kept for symmetry
            "enum" => list.Any(a => a is EnumDataTypeAttribute or RangeAttribute),
            "collection" => list.Any(a => a is MaxLengthAttribute or LengthAttribute),
            _ => false,
        };
    }

    private static bool FvBounds(IValidatorDescriptor? d, string member, string kind)
    {
        if (d is null) return false;
        var comps = d.GetRulesForMember(member).SelectMany(r => r.Components).Select(c => c.Validator).ToList();
        bool lower = false, upper = false;
        foreach (var v in comps)
        {
            switch (v)
            {
                case IBetweenValidator: lower = upper = true; break;
                case IComparisonValidator c when c.Comparison is Comparison.GreaterThan or Comparison.GreaterThanOrEqual:
                    lower = true; break;
                case IComparisonValidator c when c.Comparison is Comparison.LessThan or Comparison.LessThanOrEqual:
                    upper = true; break;
                case IComparisonValidator { Comparison: Comparison.Equal }: lower = upper = true; break;
            }
        }
        // Must(...) can't be read back; bounded custom checks use the
        // IBoundingValidator types in Common/Validation (OneOf, MaxCount).
        var custom = comps.OfType<IBoundingValidator>().ToList();
        return kind switch
        {
            "number" => (lower && upper) || custom.Any(v => !IsMaxCount(v)),
            "string" => comps.Any(v => v is ILengthValidator l && l.Max > 0)
                        || custom.Any(v => !IsMaxCount(v)),
            "enum" => comps.Any(v => v.GetType().Name.StartsWith("EnumValidator")
                                  || v.GetType().Name.StartsWith("StringEnumValidator"))
                      || custom.Any(v => !IsMaxCount(v)),
            "collection" => custom.Any(v => IsMaxCount(v)),
            _ => false,
        };
    }

    private static bool IsMaxCount(object v) =>
        v.GetType().IsGenericType && v.GetType().GetGenericTypeDefinition() == typeof(ListMaxCount<,>);

    private static Dictionary<Type, IValidator> ValidatorsByType() =>
        Api.GetTypes()
            .Where(t => !t.IsAbstract && !t.IsGenericTypeDefinition && typeof(IValidator).IsAssignableFrom(t)
                        && t.GetConstructor(Type.EmptyTypes) is not null)
            .Select(t => (IValidator)Activator.CreateInstance(t)!)
            .Select(v => (target: v.GetType().GetInterfaces()
                .FirstOrDefault(i => i.IsGenericType && i.GetGenericTypeDefinition() == typeof(IValidator<>))
                ?.GetGenericArguments()[0], v))
            .Where(x => x.target is not null)
            .GroupBy(x => x.target!)
            .ToDictionary(g => g.Key, g => g.First().v);

    // ── type helpers ───────────────────────────────────────────────────────

    private static Type Nullable(Type t) => System.Nullable.GetUnderlyingType(t) ?? t;

    /// <summary>T for T?, T[], List&lt;T&gt;, IEnumerable&lt;T&gt;…; else the type itself.</summary>
    private static Type Unwrap(Type t)
    {
        t = Nullable(t);
        if (t == typeof(string)) return t;
        if (t.IsArray) return Nullable(t.GetElementType()!);
        if (typeof(IEnumerable).IsAssignableFrom(t) && t.IsGenericType
            && !t.GetGenericTypeDefinition().Name.StartsWith("Dictionary"))
            return Nullable(t.GetGenericArguments()[0]);
        return t;
    }

    private static bool IsComplex(Type t)
    {
        t = Nullable(t);
        return t.IsClass && t != typeof(string) && t.Namespace?.StartsWith("GolfFundraiserPro") == true;
    }
}
