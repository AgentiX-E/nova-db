import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installCandidatePreVoteGuard } from '../src/raft.ts';

interface FakeStateMachine {
  currentState: string;
  preVoteInProgress: boolean;
  persistentState: { getCurrentTerm(): number };
  becomeFollowerUnlocked(term: number, leaderId: number | null): Promise<void>;
  startPreVoteUnlocked(): Promise<void>;
  handleElectionTimeoutUnlocked(): Promise<void>;
}

function fakeStateMachine(state: string, preVoteInProgress: boolean): {
  machine: FakeStateMachine;
  events: string[];
} {
  const events: string[] = [];
  const machine: FakeStateMachine = {
    currentState: state,
    preVoteInProgress,
    persistentState: { getCurrentTerm: () => 7 },
    async becomeFollowerUnlocked(term: number, leaderId: number | null): Promise<void> {
      events.push(`follower:${term}:${String(leaderId)}`);
      machine.currentState = 'Follower';
      machine.preVoteInProgress = false;
    },
    async startPreVoteUnlocked(): Promise<void> {
      events.push('preVote');
      machine.preVoteInProgress = true;
    },
    async handleElectionTimeoutUnlocked(): Promise<void> {
      events.push('original');
    },
  };
  return { machine, events };
}

test('candidate timeout steps down and starts a pre-vote round', async () => {
  const { machine, events } = fakeStateMachine('Candidate', false);
  installCandidatePreVoteGuard(machine);
  await machine.handleElectionTimeoutUnlocked();
  assert.deepEqual(events, ['follower:7:null', 'preVote']);
  assert.equal(machine.currentState, 'Follower');
  assert.equal(machine.preVoteInProgress, true);
});

test('follower and in-progress pre-vote timeouts keep the base behavior', async () => {
  const follower = fakeStateMachine('Follower', false);
  installCandidatePreVoteGuard(follower.machine);
  await follower.machine.handleElectionTimeoutUnlocked();
  assert.deepEqual(follower.events, ['original']);

  const preVoting = fakeStateMachine('Candidate', true);
  installCandidatePreVoteGuard(preVoting.machine);
  await preVoting.machine.handleElectionTimeoutUnlocked();
  assert.deepEqual(preVoting.events, ['original']);
});
