import test from 'node:test';
import assert from 'node:assert/strict';
import {conversationMatches} from '../search.mjs';

test('conversation titles match ordered abbreviations across words and case', () => {
 for (const query of ['eng', ' ENgtM ', 'Engineering Team', '']) {
  assert.equal(conversationMatches('Engineering Team', query), true, query);
 }
 for (const query of ['teameng', 'mmm', 'xyz']) {
  assert.equal(conversationMatches('Engineering Team', query), false, query);
 }
 assert.equal(conversationMatches(undefined, 'x'), false);
});
