import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { TmCheckbox } from "../TmField";

describe("TmCheckbox native semantics", () => {
  it.each([true, false])("renders a native input with checked=%s and a decorative mark", (checked) => {
    const html = renderToStaticMarkup(<TmCheckbox
      id="schedule" name="schedule" value="daily" checked={checked} onChange={() => {}}
      label="Schedule" hint="Changes need to be saved." aria-describedby="context" required disabled
    />);
    expect(html).toContain('<label for="schedule"');
    const input = html.match(/<input[^>]+>/)?.[0];
    expect(input).toContain('type="checkbox"');
    expect(input).toContain('id="schedule"');
    expect(input).toContain('name="schedule"');
    expect(input).toContain('value="daily"');
    expect(input).toContain('disabled=""');
    expect(input).toContain('required=""');
    expect(input).toContain('aria-describedby="context schedule-hint"');
    expect(input?.includes('checked=""')).toBe(checked);
    expect(html).toMatch(/<span aria-hidden="true"[^>]*><svg[^>]*><path pathLength="1"/i);
    expect(html).toContain('id="schedule-hint"');
  });
});
