// @vitest-environment jsdom
//
// Scanner and mapper behaviour found on captured real application forms
// (fixtures/real, fixtures/real-heldout; evals/real-forms-eval.test.ts). Each
// case is the smallest markup that reproduces what the platform does.

import { describe, expect, it } from "vitest";
import { scanDocument } from "../src/content/scan/scanner";
import { mapFields, currencyMismatch } from "@shared/mapper";
import { emptyProfile, type AtsId } from "@shared/types";

function scan(html: string, ats: AtsId = "generic") {
  document.body.innerHTML = html;
  return scanDocument(document, { ats, framePath: "top", assumeLayout: true }).signals;
}

function profile() {
  const p = emptyProfile();
  p.basics = { firstName: "Ada", lastName: "Lovelace", email: "ada@example.com", phone: "+44 20 7946 0958", pronouns: "she/her" };
  p.location = { street: "", city: "London", region: "", country: "United Kingdom", postalCode: "" };
  p.links = { linkedin: "https://linkedin.com/in/ada", github: "", portfolio: "", website: "https://ada.dev" };
  p.explicit = { ...p.explicit, workAuth: "Yes", requiresSponsorship: "No", salary: "$150,000" };
  return p;
}

function decide(html: string, ats: AtsId = "generic") {
  const signals = scan(html, ats);
  const docs = [{ id: "r", role: "resume" as const, fileName: "cv.pdf", mime: "application/pdf", size: 1, addedAt: 0 }, { id: "c", role: "coverLetter" as const, fileName: "cover.pdf", mime: "application/pdf", size: 1, addedAt: 0 }];
  return { signals, decisions: mapFields(signals, { ats, profile: profile(), savedAnswers: [], documents: docs, dateFormatHint: "MM/DD/YYYY" }) };
}

describe("bot traps (Recruitee)", () => {
  it("never fills a honeypot field hidden from people", () => {
    const { decisions } = decide(`
      <div aria-hidden="true"><label for="job-application-honeypot-r4n">Website</label>
        <input id="job-application-honeypot-r4n" type="text" name="website" tabindex="-1" autocomplete="off"></div>
      <label for="real">Website</label><input id="real" type="text">`);
    expect(decisions.map((d) => d.action)).toEqual(["abstain", "fill"]);
  });
  it("skips captcha response fields entirely", () => {
    expect(scan(`<textarea name="g-recaptcha-response" id="g-recaptcha-response-100000"></textarea>`)).toHaveLength(0);
  });
});

describe("question labels", () => {
  it("names a radio group from its radiogroup's aria-labelledby, not an option (Workable)", () => {
    const [s] = scan(`
      <span id="q1">Are you eligible to work in the country you are applying?</span>
      <fieldset role="radiogroup" aria-labelledby="q1">
        <label><input type="radio" name="QA_1" value="true" aria-hidden="true" tabindex="-1"><span>YES</span></label>
        <label><input type="radio" name="QA_1" value="false" aria-hidden="true" tabindex="-1"><span>NO</span></label>
      </fieldset>`);
    expect(s?.label).toBe("Are you eligible to work in the country you are applying?");
    expect(s?.visible).toBe(true); // custom radios hide the native input, which still answers
  });
  it("climbs past the options list to the question text (Lever surveys)", () => {
    const [s] = scan(`
      <li><div><div>What best describes your gender?</div></div><div><ul>
        <li><label><input type="radio" name="g" value="Woman"><span>Woman</span></label></li>
        <li><label><input type="radio" name="g" value="Man"><span>Man</span></label></li></ul></div></li>`);
    expect(s?.label).toBe("What best describes your gender?");
  });
  it("uses the question <label> beside the options (Ashby)", () => {
    const [s] = scan(`
      <div><fieldset><label for="b0a5">What pronouns would you like our team to use?</label>
        <div><input type="radio" id="o0" name="p"><label for="o0">He/Him</label></div>
        <div><input type="radio" id="o1" name="p"><label for="o1">She/Her</label></div></fieldset></div>`);
    expect(s?.label).toBe("What pronouns would you like our team to use?");
  });
  it("groups name-less radios in one list (Gem)", () => {
    const signals = scan(`
      <div><div>Will you require sponsorship?</div><div><div>
        <div><input id="a" type="radio"><label for="a">Yes</label></div>
        <div><input id="b" type="radio"><label for="b">No</label></div></div></div></div>`);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.label).toBe("Will you require sponsorship?");
  });
  it("groups option checkboxes in one fieldset, each named after its option (Ashby EEO)", () => {
    const signals = scan(`
      <fieldset><label for="q">What is your racial/ethnic identity?</label>
        <div><input type="checkbox" id="c0" name="Asian"><label for="c0">Asian</label></div>
        <div><input type="checkbox" id="c1" name="White"><label for="c1">White</label></div></fieldset>`);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.kind).toBe("multiselect");
    expect(signals[0]?.label).toBe("What is your racial/ethnic identity?");
  });
  it("reads a <label for> that names the control by its name attribute (Ashby yes/no)", () => {
    const [s] = scan(`<div><label for="839a">Are you authorized to work in the country?</label>
      <div><button data-option="yes">Yes</button><button data-option="no">No</button>
      <input type="checkbox" tabindex="-1" name="839a"></div></div>`);
    expect(s?.label).toBe("Are you authorized to work in the country?");
  });
  it("reads a field container's only label when its `for` points nowhere (Ashby location)", () => {
    const [s] = scan(`<div><label for="_systemfield_location">Where are you currently located?</label>
      <div><input placeholder="Start typing..." role="combobox"></div></div>`);
    expect(s?.label).toBe("Where are you currently located?");
  });
  it("prefers the question over an instruction placeholder (Lever custom questions)", () => {
    const [s] = scan(`<li><div><div>Preferred Name | What would you like us to call you?</div></div>
      <div><input type="text" placeholder="Type your response" name="cards[x][field1]"></div></li>`);
    expect(s?.label).toBe("Preferred Name | What would you like us to call you?");
  });
  it("leaves a wrapped <select>'s options out of its label (Lever location)", () => {
    const [s] = scan(`<label><div>What is your location?</div><div><select><option>Select...</option><option>Albania</option></select></div></label>`);
    expect(s?.label).toBe("What is your location?");
  });
  it("names an 'Attach' upload from its group (Greenhouse) or its label's aria-labelledby (Rippling)", () => {
    const signals = scan(`
      <div role="group" aria-labelledby="ul"><div id="ul">Resume/CV</div>
        <label for="resume">Attach</label><input id="resume" type="file"></div>
      <span id="f8">Cover letter</span><div id="n">Total 0 file selected</div>
      <label aria-labelledby="n f8"><input type="file"><button type="button">Drop or select (.pdf)</button></label>`);
    expect(signals.map((s) => s.label)).toEqual(["Resume/CV", "Total 0 file selected Cover letter"]);
  });
  it("treats inline display:none as hidden even without a window", () => {
    const [s] = scan(`<label for="p">Pronouns</label><input id="p" style="display:none;" type="text">`);
    expect(s?.visible).toBe(false);
  });
});

describe("mapping on real forms", () => {
  it("never types a file name into a 'Cover letter' text box", () => {
    const { decisions } = decide(`<label for="cl">Cover letter</label><textarea id="cl"></textarea>`);
    expect(decisions[0]?.action).toBe("abstain");
  });
  it("won't put a USD salary into a field asking for EUR", () => {
    expect(currencyMismatch("What are your salary expectations? (gross, annual, in EUR)", "$150,000")).toBe(true);
    expect(currencyMismatch("Expected salary", "$150,000")).toBe(false);
    expect(currencyMismatch("Salary (USD)", "$150,000")).toBe(false);
  });
  it("answers a yes/no checkbox from a saved Yes/No", () => {
    const { decisions } = decide(`<div><label for="wa">Are you legally authorized to work in the country where the job is located?</label>
      <div><input type="checkbox" name="wa"></div></div>`);
    expect(decisions[0]?.action).toMatch(/^fill/);
    expect(decisions[0]?.checked).toBe(true);
  });
  it("answers a country list labelled 'Location' with the country", () => {
    const countries = ["Albania", "Austria", "Belgium", "Canada", "Chile", "Denmark", "Egypt", "France", "Germany", "Ghana", "India", "Ireland", "Italy", "Japan", "Kenya", "Mexico", "Nigeria", "Norway", "Peru", "Spain", "Sweden", "United Kingdom"];
    const { decisions } = decide(`<label for="loc">What is your location?</label><select id="loc">${countries.map((c) => `<option>${c}</option>`).join("")}</select>`);
    expect(decisions[0]?.canonical).toBe("location.country");
    expect(decisions[0]?.value).toBe("United Kingdom");
  });
  it("doesn't put the full name in a relabelled 'Preferred First Name' system field (Ashby)", () => {
    const { decisions } = decide(`<label for="_systemfield_name">Preferred First Name</label><input id="_systemfield_name" name="_systemfield_name" type="text">`, "ashby");
    expect(decisions[0]?.canonical).not.toBe("basics.fullName");
  });
  it("leaves Twitter/X empty instead of guessing a URL", () => {
    const { decisions } = decide(`<label for="tw">Twitter</label><input id="tw" type="text">`);
    expect(decisions[0]?.action).not.toMatch(/^fill/);
  });
});
