import assert from 'node:assert/strict';
import test from 'node:test';
import {pinned as p,verifyApiScope} from './verify-vrbo-contact-notice-api-scope.mjs';
const fixture=()=>({eventName:'pull_request',event:{number:549,pull_request:{draft:true,
  base:{sha:p.b,ref:p.baseRef,repo:{full_name:p.r}},head:{sha:'1'.repeat(40),ref:p.branch,repo:{full_name:p.r}}}},
  ancestor:p.b,parents:[p.h],runtimePaths:[...p.diff].reverse(),controlPaths:[...p.edits].reverse(),
  tree:'2'.repeat(40),checkoutTree:'2'.repeat(40),blobs:[...p.blobs]});
test('exact API draft accepted',()=>verifyApiScope(fixture()));
for(const [name,mutate] of [
  ['manual event',v=>v.eventName='workflow_dispatch'],
  ['worker PR',v=>v.event.number=550],
  ['not a draft',v=>v.event.pull_request.draft=false],
  ['foreign fork',v=>v.event.pull_request.head.repo.full_name='unrelated/backend'],
  ['moved release',v=>v.event.pull_request.base.sha='3'.repeat(40)],
  ['wrong ancestry',v=>v.ancestor='3'.repeat(40)],
  ['wrong release branch',v=>v.event.pull_request.base.ref='main'],
  ['rewritten API',v=>v.parents[0]='3'.repeat(40)],
  ['merge child',v=>v.parents.push('3'.repeat(40))],
  ['wrong checkout',v=>v.checkoutTree='3'.repeat(40)],
  ['runtime drift',v=>v.runtimePaths.pop()],
  ['unauthorized worker',v=>v.controlPaths.push('src/workers/reservation.worker.ts')],
  ['missing control path',v=>v.controlPaths.pop()],
  ...['base schema','candidate schema','migration','TTLock provider','TTLock contract'].map((name,i)=>[name,v=>v.blobs[i]='3'.repeat(40)]),
]) test('rejects '+name,()=>{const v=fixture();mutate(v);assert.throws(()=>verifyApiScope(v));});
