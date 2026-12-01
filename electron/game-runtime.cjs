function parseJavaMajor(output) {
  const match = String(output).match(/(?:java|openjdk)(?:\s+version)?\s+["']?(\d+(?:\.\d+)?)/i);
  if (!match) return undefined;
  const version = match[1];
  const major = version.startsWith('1.') ? Number(version.split('.')[1]) : Number(version.split('.')[0]);
  return Number.isInteger(major) && major > 0 ? major : undefined;
}

function requiredJavaMajor(version) {
  const declared = Number(version?.javaVersion?.majorVersion);
  if (Number.isInteger(declared) && declared > 0) return declared;
  const minecraftVersion = String(version?.minecraftVersion || version?.id || '');
  const match = minecraftVersion.match(/^1\.(\d+)(?:\.(\d+))?/);
  if (!match) throw new Error('Minecraft version metadata does not declare a Java requirement.');
  const minor = Number(match[1]);
  const patch = Number(match[2] || 0);
  if (minor >= 20 && (minor > 20 || patch >= 5)) return 21;
  if (minor >= 18) return 17;
  if (minor === 17) return 16;
  return 8;
}

async function chooseJavaRuntime(explicitPath, candidates, requiredMajor, readMajor) {
  if (explicitPath) {
    let major;
    try {
      major = await readMajor(explicitPath);
    } catch (error) {
      throw new Error(`The selected Java executable could not be started: ${error.message}`);
    }
    if (!major) throw new Error('The selected Java executable did not report a recognizable Java version.');
    if (major < requiredMajor) {
      throw new Error(`Minecraft requires Java ${requiredMajor} or newer, but the selected runtime is Java ${major}. Choose a compatible Java executable in profile or launcher settings.`);
    }
    return { path: explicitPath, major };
  }

  const available = [];
  for (const candidate of candidates) {
    try {
      const major = await readMajor(candidate);
      if (major) available.push({ path: candidate, major });
    } catch {
      continue;
    }
  }
  const compatible = available
    .filter((java) => java.major >= requiredMajor)
    .sort((left, right) => left.major - right.major);
  if (compatible.length) return compatible[0];
  const found = available.length ? ` Detected Java ${available.map((java) => java.major).join(', ')}.` : '';
  throw new Error(`Minecraft requires Java ${requiredMajor} or newer, but no compatible Java runtime was found.${found} Install the required Java version or set its executable in Settings.`);
}

module.exports = { chooseJavaRuntime, parseJavaMajor, requiredJavaMajor };
