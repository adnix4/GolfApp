import { describe, it, expect } from 'vitest';
import { jsonLdHtml } from '../jsonLd';

describe('jsonLdHtml', () => {
  it('cannot close the script block it is written into', () => {
    const html = jsonLdHtml({ name: 'Open</script><script>alert(1)</script><!--' });
    expect(html).not.toContain('<');
  });

  it('still parses back to the original values', () => {
    const data = { name: 'A < B </script>', organizer: { name: 'Boosters & Co' } };
    expect(JSON.parse(jsonLdHtml(data))).toEqual(data);
  });
});
