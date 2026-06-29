import { test, expect } from 'bun:test'
import { decidePush, createPrefsStore, FEATURE } from './notifications.mjs'

test('requires_action with push pref ON decides push', () => {
  const prefs = { feature_preference: { [FEATURE]: { enable_push: true, enable_email: true } } }
  expect(decidePush('requires_action', prefs)).toEqual({ push: true, email: true, feature: FEATURE })
})

test('default prefs never push (honest default)', () => {
  const store = createPrefsStore()
  expect(decidePush('requires_action', store.get())).toEqual({ push: false, email: false, feature: FEATURE })
})

test('non-requires_action status pushes nothing even with prefs on', () => {
  const prefs = { feature_preference: { [FEATURE]: { enable_push: true } } }
  expect(decidePush('idle', prefs)).toEqual({ push: false, email: false, feature: FEATURE })
})

test('prefs store accepts the bundle shape and serves it back', () => {
  const store = createPrefsStore()
  store.put({ preferences: { feature_preference: { [FEATURE]: { enable_push: true } } } })
  expect(decidePush('requires_action', store.get())).toMatchObject({ push: true, email: false })
})

test('malformed prefs are ignored, decision stays false (no poisoning)', () => {
  const store = createPrefsStore()
  store.put({ preferences: null }); store.put({ foo: 1 })
  expect(decidePush('requires_action', store.get())).toEqual({ push: false, email: false, feature: FEATURE })
})
