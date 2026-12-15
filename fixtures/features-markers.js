// Synthetic values shared by the scripted model and test/v2-features.test.js.
// The model reports the names it recognizes and never quotes the request itself.
export const instructions = {
  // A model name. Only Harness's default persona line quotes it.
  builtin: 'fixture-model-cedar-481',
  append: 'Fixture appended rule maple-352.',
  // Harness treats {{name}} as a prompt variable. Client text must stay literal.
  literal: 'Fixture literal rule {{unset_variable}}.',
  replacement: 'Fixture replacement rule birch-690.',
  override: 'Fixture override rule aspen-207.',
};

export const content = {
  opening: 'opening-528',
  resourceUri: 'file:///fixture/notes-146.md',
  resourceText: 'embedded-835 🥝',
  linkName: 'Orchard guide',
  linkUri: 'file:///fixture/linked-316.md',
  closing: 'closing-964',
};
