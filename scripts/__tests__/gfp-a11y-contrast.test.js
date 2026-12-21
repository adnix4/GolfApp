'use strict';
// Run: npm run test:scripts  (node --test, no extra dependencies)
//
// gfp-a11y/no-low-contrast-text, the "text on a fill set elsewhere" check:
// a Text's colour against the fill under it, when the two live in different
// style objects (the button View and the label Text), which is how white on
// the #27ae60 / #f39c12 status fills got past the single-object pair check.
const test = require('node:test');
const { RuleTester } = require('eslint');

RuleTester.describe = test.describe;
RuleTester.it = test.it;
RuleTester.itOnly = test.it.only;

test('no-low-contrast-text', async () => {
  const { default: plugin } = await import('../../eslint-rules/gfp-a11y.mjs');
  const rule = plugin.rules['no-low-contrast-text'];
  const tester = new RuleTester({
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
  });

  const sheet = `
    const styles = StyleSheet.create({
      btn:      { backgroundColor: '#27ae60', padding: 8 },
      okBtn:    { backgroundColor: '#1a7f43', padding: 8 },
      label:    { color: '#fff', fontWeight: '700' },
      darkText: { color: '#1a1a1a' },
    });`;

  tester.run('no-low-contrast-text', rule, {
    valid: [
      // The fill is the *Text shade: white reads 5.05:1.
      `const A = () => <View style={styles.okBtn}><Text style={styles.label}>Go</Text></View>;${sheet}`,
      // Dark text on the light green fill.
      `const A = () => <View style={styles.btn}><Text style={styles.darkText}>Go</Text></View>;${sheet}`,
      // A fill decided at runtime (the brand) is not this rule's to judge.
      `const A = () => <View style={[styles.btn, { backgroundColor: theme.colors.primary }]}><Text style={styles.label}>Go</Text></View>;${sheet}`,
      // A style from elsewhere between them may set its own fill.
      `const A = () => <View style={styles.btn}><View style={c.card}><Text style={styles.label}>Go</Text></View></View>;${sheet}`,
      // A modal draws on its own layer, not on the screen behind it.
      `const A = () => <View style={styles.btn}><Modal><Text style={styles.label}>Go</Text></Modal></View>;${sheet}`,
      // Fill and colour both conditional: which goes with which is not visible.
      `const A = () => <View style={ok ? styles.okBtn : styles.btn}><Text style={[styles.label, !ok && styles.darkText]}>Go</Text></View>;${sheet}`,
    ],
    invalid: [
      {
        code: `const A = () => <View style={styles.btn}><Text style={styles.label}>Go</Text></View>;${sheet}`,
        errors: [{ messageId: 'onFill' }],
      },
      {
        // The fill from a style array and a token, the label in its own object.
        code: `const A = () => <Pressable style={[styles.okBtn, { backgroundColor: status.success }]}><Text style={styles.label}>Go</Text></Pressable>;${sheet}`,
        errors: [{ messageId: 'onFill' }],
      },
      {
        // Either branch of a fill can be the one under the label.
        code: `const A = () => <View style={{ backgroundColor: off ? '#aaa' : '#1a7f43' }}><Text style={styles.label}>Go</Text></View>;${sheet}`,
        errors: [{ messageId: 'onFill' }],
      },
      {
        // Pressable's function style.
        code: `const A = () => <Pressable style={({ pressed }) => [styles.okBtn, { backgroundColor: pressed ? '#1e8449' : '#27ae60' }]}><Text style={styles.label}>Go</Text></Pressable>;${sheet}`,
        errors: [{ messageId: 'onFill' }],
      },
    ],
  });
});
