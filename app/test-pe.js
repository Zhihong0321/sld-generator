const assert = require('node:assert/strict');
const { traceToLayout } = require('./pe');
const trace = {
  modules: [[10, 20, 10, 20], [20, 20, 10, 20]],
  footprint: [[0,0], [60,0], [60,60], [40,60], [40,50], [0,50], [0,0]],
  obstructions: [[40,10,10,15]],
  outlines: [{points: [[0,0], [40,40], [60,0]]}],
};
const {layout, count} = traceToLayout(trace);
assert.equal(count, 2);
assert.deepEqual(layout.outlines, [
  {points: [[0,0],[6,0],[6,6],[4,6],[4,5],[0,5]]},
  {rect: [4,1,1,1.5]},
]);
for (const footprint of [null, [], [[0,0],[1,1],[2,2]], [[0,0],[50,50],[60,0],[0,40]], [[0,0],null,[10,10],[0,10]]]) {
  const r = traceToLayout({...trace, footprint});
  assert.equal(r.count, 2);        // panels are still drawn
  assert.ok(r.noOutline && r.notes.length);
}
console.log('Flat PE trace tests passed.');
