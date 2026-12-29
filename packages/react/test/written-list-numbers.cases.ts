/**
 * What a reader sees for each Markdown source, on the web and in React Native:
 * one line per block, `•` or the shown number first, nested lists indented.
 */
export const WRITTEN_LIST_CASES: readonly {
  name: string;
  source: string;
  shown: readonly string[];
  /** No numbered list is left: every number is drawn as ordinary text. */
  text?: true;
}[] = [
  {
    name: "a date after a bullet is text",
    source: "- 3. november: 2,5 timer\n- 10. november: 3,5 timer",
    shown: ["• 3. november: 2,5 timer", "• 10. november: 3,5 timer"],
  },
  { name: "a floor after a bullet is text", source: "- 2. etasje", shown: ["• 2. etasje"] },
  {
    name: "a date after a number is text",
    source: "1. 3. november\n2. 10. november",
    shown: ["1. 3. november", "2. 10. november"],
  },
  {
    name: "formatting after the number stays",
    source: "- 3. **november**: 2 timer",
    shown: ["• 3. november: 2 timer"],
  },
  {
    name: "a bullet with only a number so far",
    source: "- 3.",
    shown: ["• 3."],
  },
  {
    name: "dates on their own lines keep their days",
    source: "3. november: 2,5 timer\n10. november: 3,5 timer",
    shown: ["3. november: 2,5 timer", "10. november: 3,5 timer"],
    text: true,
  },
  {
    name: "dates in falling order keep their days",
    source: "10. november\n3. november",
    shown: ["10. november", "3. november"],
    text: true,
  },
  {
    name: "one date on a line of its own is text",
    source: "3. november var du på lageret.",
    shown: ["3. november var du på lageret."],
    text: true,
  },
  {
    name: "a date with formatting is text",
    source: "3. **november** var du på lageret.",
    shown: ["3. november var du på lageret."],
    text: true,
  },
  {
    name: "a date after ordinary text is text",
    source: "Du har ført:\n\n3. november: 2 timer\n10. november: 3 timer\n\nStemmer det?",
    shown: ["Du har ført:", "3. november: 2 timer", "10. november: 3 timer", "Stemmer det?"],
    text: true,
  },
  {
    name: "dates with a blank line between them stay apart",
    source: "3. november\n\n10. november",
    shown: ["3. november", "10. november"],
    text: true,
  },
  {
    name: "a date keeps the bullets under it",
    source: "3. november\n   - 2 timer\n10. november\n12. november",
    shown: ["3. november", "• 2 timer", "10. november", "12. november"],
    text: true,
  },
  {
    name: "a date that goes on over two lines",
    source: "3. november var du\npå lageret\n10. november var du hjemme",
    shown: ["3. november var du", "på lageret", "10. november var du hjemme"],
    text: true,
  },
  {
    name: "dates right under the text of their bullet",
    source: "- Timer:\n  1. mai: 2 timer\n  1. juni: 3 timer",
    shown: ["• Timer:", "  1. mai: 2 timer", "  1. juni: 3 timer"],
    text: true,
  },
  {
    name: "two kinds of dates right under the text of their bullet",
    source: "- Timer:\n  1. mai: 2 timer\n  1. juni: 3 timer\n  3) juli: 1 time\n- Ferdig",
    shown: ["• Timer:", "  1. mai: 2 timer", "  1. juni: 3 timer", "  3) juli: 1 time", "• Ferdig"],
    text: true,
  },
  {
    name: "days in a row can't be told from steps",
    source: "3. november\n4. november",
    shown: ["3. november", "4. november"],
  },
  {
    name: "lowercase steps stay a list",
    source: "1. measure\n2. cut",
    shown: ["1. measure", "2. cut"],
  },
  {
    name: "one lowercase step stays a list",
    source: "1. measure",
    shown: ["1. measure"],
  },
  {
    name: "one step that goes on from an earlier list",
    source: "2. Cut",
    shown: ["2. Cut"],
  },
  {
    name: "a file name in code is a step",
    source: "2. `cut.ts` cuts",
    shown: ["2. cut.ts cuts"],
  },
  {
    name: "two firsts of a month are both the first",
    source: "1. januar\n1. mai",
    shown: ["1. januar", "1. mai"],
    text: true,
  },
  {
    name: "formatted firsts of a month are both the first",
    source: "1. **januar**\n1. **mai**",
    shown: ["1. januar", "1. mai"],
    text: true,
  },
  {
    name: "items all written as 1 count up",
    source: "1. Measure\n1. Cut\n1. Assemble",
    shown: ["1. Measure", "2. Cut", "3. Assemble"],
  },
  {
    name: "formatted items all written as 1 count up",
    source: "1. **Measure** twice\n1. `Cut` once\n1. [Assemble](https://example.com)",
    shown: ["1. Measure twice", "2. Cut once", "3. Assemble"],
  },
  {
    name: "ordinary steps",
    source: "1. Measure\n2. Cut",
    shown: ["1. Measure", "2. Cut"],
  },
  {
    name: "steps that continue from an earlier list",
    source: "4. Sand\n5. Paint",
    shown: ["4. Sand", "5. Paint"],
  },
  { name: "a list that starts at zero", source: "0. Plan\n1. Cut", shown: ["0. Plan", "1. Cut"] },
  {
    name: "steps with blank lines between them",
    source: "1. Measure\n\n2. Cut\n\n   Mind the edge.",
    shown: ["1. Measure", "2. Cut", "  Mind the edge."],
  },
  {
    name: "steps under a bullet",
    source: "- Do this:\n  1. Measure\n  2. Cut",
    shown: ["• Do this:", "  1. Measure", "  2. Cut"],
  },
  {
    name: "steps that start on the bullet's line",
    source: "- 1. Measure\n  2. Cut",
    shown: ["•", "  1. Measure", "  2. Cut"],
  },
  {
    name: "one step under a bullet stays a list",
    source: "- Do this:\n  1. Measure",
    shown: ["• Do this:", "  1. Measure"],
  },
  {
    name: "bullets under a step",
    source: "1. Cut\n   - the board\n   - the edge\n2. Sand",
    shown: ["1. Cut", "  • the board", "  • the edge", "2. Sand"],
  },
  {
    name: "a bullet that is text keeps what is under it",
    source: "- 2. etasje\n     - four windows",
    shown: ["• 2. etasje", "  • four windows"],
  },
  {
    name: "a second paragraph under a date after a bullet stays its own",
    source: "- 3. november\n\n     More text",
    shown: ["• 3. november", "  More text"],
  },
  {
    name: "a second paragraph under the bullet stays its own",
    source: "- 3. november\n\n  More text",
    shown: ["• 3. november", "  More text"],
  },
  {
    name: "text on the line after the number",
    source: "- 3.\n     november",
    shown: ["• 3. november"],
  },
  {
    name: "several numbers in a row keep their order",
    source: "- 3. 2. 1. Go",
    shown: ["• 3. 2. 1. Go"],
  },
  {
    name: "numbers in a row with their text in a paragraph below",
    source: "- 2. 1.\n\n     npm",
    shown: ["• 2. 1.", "  npm"],
  },
  {
    name: "dates under an item with a blank line between them stay on their own lines",
    source: "- Timer:\n  1. mai: 2 timer\n\n  3. juni: 3 timer",
    shown: ["• Timer:", "  1. mai: 2 timer", "  3. juni: 3 timer"],
  },
  { name: "a parenthesis after the number", source: "- 3) november", shown: ["• 3) november"] },
  { name: "a tab after the number", source: "- 3.\tnovember", shown: ["• 3. november"] },
  {
    name: "a list that starts below its bullet stays a list",
    source: "-\n  3. Cut",
    shown: ["•", "  3. Cut"],
  },
  {
    name: "a date that starts below its bullet is text",
    source: "-\n  3. november",
    shown: ["• 3. november"],
    text: true,
  },
  {
    name: "a list inside a quote",
    source: "> 3. november\n> 10. november",
    shown: ["3. november", "10. november"],
    text: true,
  },
  {
    name: "a sentence that ends in a number is not a list",
    source: "It took 3. No more.",
    shown: ["It took 3. No more."],
  },
];
