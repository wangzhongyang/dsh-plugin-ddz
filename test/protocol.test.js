import test from 'node:test'
import assert from 'node:assert/strict'
import { cardText, cards, decisionKey, needsAction, publicSpectatorSnapshot } from '../lib/protocol.js'

test('cardText 映射普通牌与王', () => {
  assert.equal(cardText(0), '♠3')
  assert.equal(cardText(1), '♥3')
  assert.equal(cardText(2), '♣3')
  assert.equal(cardText(3), '♦3')
  assert.equal(cardText(51), '♦2')
  assert.equal(cardText(52), '小王')
  assert.equal(cardText(53), '大王')
  assert.equal(cardText(99), '?99')
})

test('cards 输出 id 与文本', () => {
  assert.deepEqual(cards([52, 0]), [
    { id: 52, text: '小王' },
    { id: 0, text: '♠3' },
  ])
  assert.deepEqual(cards(undefined), [])
})

test('decisionKey 随阶段、轮次与上一手变化', () => {
  const base = { phase: 'playing', turnSeat: 1, lastPlay: { cards: [3, 4] }, passCount: 0, seat: 0, hand: [1, 2] }
  const key = decisionKey(base)
  assert.notEqual(key, decisionKey({ ...base, turnSeat: 2 }))
  assert.notEqual(key, decisionKey({ ...base, lastPlay: { cards: [5, 6] } }))
  assert.notEqual(key, decisionKey({ ...base, passCount: 1 }))
  assert.equal(key, decisionKey({ ...base }))
})

test('needsAction 取决于 actions', () => {
  assert.equal(needsAction({ actions: ['play'] }), true)
  assert.equal(needsAction({ actions: [] }), false)
})

test('观战快照只保留公开字段', () => {
  const snapshot = publicSpectatorSnapshot({
    spectating: true,
    roomCode: 'ABC123',
    phase: 'playing',
    turnSeat: 2,
    deadline: 123,
    multiplier: 4,
    landlordSeat: 1,
    bottomCards: [52],
    handCounts: [5, 6, 7],
    revealedSeats: [1],
    lastPlay: { cards: [3, 4] },
    playedCards: [0, 1],
    passCount: 1,
    settlement: null,
    seat: -1,
    hand: [],
    actions: [],
  })
  assert.equal(snapshot.roomCode, 'ABC123')
  assert.equal(snapshot.phase, 'playing')
  assert.deepEqual(snapshot.bottomCards, [{ id: 52, text: '小王' }])
  assert.equal('hand' in snapshot, false)
  assert.equal('actions' in snapshot, false)
  assert.equal('seat' in snapshot, false)
})
