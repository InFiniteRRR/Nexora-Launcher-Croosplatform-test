const assert = require('node:assert/strict');
const test = require('node:test');

const { chooseJavaRuntime, parseJavaMajor, requiredJavaMajor } = require('./game-runtime.cjs');

test('Java version parser supports legacy and modern version output', () => {
  assert.equal(parseJavaMajor('java version "1.8.0_412"'), 8);
  assert.equal(parseJavaMajor('openjdk version "17.0.12" 2024-07-16'), 17);
  assert.equal(parseJavaMajor('java version "26.0.2" 2026-07-21'), 26);
  assert.equal(parseJavaMajor('not a Java version'), undefined);
});

test('Java requirement uses Mojang metadata with compatibility fallbacks', () => {
  assert.equal(requiredJavaMajor({ javaVersion: { majorVersion: 25 }, id: '1.21.1' }), 25);
  assert.equal(requiredJavaMajor({ minecraftVersion: '1.20.4' }), 17);
  assert.equal(requiredJavaMajor({ minecraftVersion: '1.20.5' }), 21);
  assert.equal(requiredJavaMajor({ minecraftVersion: '1.17.1' }), 16);
  assert.equal(requiredJavaMajor({ minecraftVersion: '1.16.5' }), 8);
});

test('Java selection prefers an exact compatible major and rejects explicit old Java', async () => {
  const majors = new Map([['java-17', 17], ['java-21', 21], ['java-25', 25]]);
  const readMajor = async (javaPath) => majors.get(javaPath);
  assert.deepEqual(
    await chooseJavaRuntime('', ['java-25', 'java-21'], 21, readMajor),
    { path: 'java-21', major: 21 },
  );
  await assert.rejects(
    () => chooseJavaRuntime('java-17', [], 21, readMajor),
    /requires Java 21 or newer/,
  );
});
