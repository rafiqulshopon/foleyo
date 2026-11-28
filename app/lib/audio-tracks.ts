import {
  BlobSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  FlacOutputFormat,
  Input,
  MATROSKA,
  MP4,
  Mp3OutputFormat,
  Mp4OutputFormat,
  OGG,
  OggOutputFormat,
  Output,
  QTFF,
  WavOutputFormat,
  WEBM,
  WebMOutputFormat,
  type AudioCodec,
  type OutputFormat,
} from 'mediabunny';
import type { AudioTrackPreference } from '@/app/lib/course-settings';
import type { ExternalAudioInfo } from '@/app/types';

export const GLOBAL_AUDIO_PREF_KEY = 'foleyo_audio_preference';

export interface LessonAudioTrack {
  /** Stable unique identifier within this lesson (e.g. 'embedded-2' or 'external-01.hi.m4a'). */
  id: string;
  /** Embedded inside the video container or sidecar audio file. */
  source: 'embedded' | 'external';
  /** 0-based index among embedded audio tracks (when source === 'embedded'). */
  embeddedIndex?: number;
  /** Container track ID reported by Mediabunny (when source === 'embedded'). */
  containerTrackId?: number;
  /** Sidecar file handle (when source === 'external'). */
  fileHandle?: FileSystemFileHandle;
  /** Normalized ISO 639-1 / BCP-47 language code (undefined if unknown/'und'). */
  language?: string;
  /** Raw track name from container metadata or sidecar filename tag. */
  rawName?: string;
  /** Human-readable display label (always non-empty and disambiguated). */
  label: string;
  /** Whether this is the track `<video>` plays natively by default. */
  isNativeDefault: boolean;
  /** Audio codec name (e.g. 'aac', 'opus', 'mp3', 'ac3'), if known. */
  codec?: string | null;
  /** Number of channels (e.g. 2 = Stereo, 6 = 5.1). */
  channels?: number;
  /** Sample rate in Hz. */
  sampleRate?: number;
}

export interface ExtractedAudioResult {
  url: string;
  /** Seconds the audio starts after video t=0 (0 for normal tracks). */
  timeOffset: number;
  mimeType: string;
}

export class UnsupportedAudioCodecError extends Error {
  readonly codec: string | null;

  constructor(codec: string | null) {
    const codecLabel = codec ? codec.toUpperCase() : 'unknown';
    super(
      `This audio track uses the ${codecLabel} codec, which your browser cannot decode directly.`
    );
    this.name = 'UnsupportedAudioCodecError';
    this.codec = codec;
  }
}

/**
 * ISO 639-2/T, ISO 639-2/B, and common language names mapped to ISO 639-1 codes
 * so tracks tagged `eng` vs `en`, `hin` vs `hi`, `fre` vs `fra` vs `fr`, or
 * `"Hindi"` all match reliably across videos and sessions.
 */
const ISO_639_2_TO_1: Record<string, string> = {
  afr: 'af',
  ara: 'ar',
  ben: 'bn',
  bul: 'bg',
  cat: 'ca',
  ces: 'cs',
  cze: 'cs',
  chi: 'zh',
  zho: 'zh',
  dan: 'da',
  deu: 'de',
  ger: 'de',
  ell: 'el',
  gre: 'el',
  eng: 'en',
  spa: 'es',
  est: 'et',
  fas: 'fa',
  per: 'fa',
  fin: 'fi',
  fra: 'fr',
  fre: 'fr',
  guj: 'gu',
  heb: 'he',
  hin: 'hi',
  hrv: 'hr',
  hun: 'hu',
  ind: 'id',
  ita: 'it',
  jpn: 'ja',
  kan: 'kn',
  kor: 'ko',
  lit: 'lt',
  lav: 'lv',
  mal: 'ml',
  mar: 'mr',
  msa: 'ms',
  may: 'ms',
  nep: 'ne',
  nld: 'nl',
  dut: 'nl',
  nor: 'no',
  nob: 'nb',
  nno: 'nn',
  pan: 'pa',
  pol: 'pl',
  por: 'pt',
  ron: 'ro',
  rum: 'ro',
  rus: 'ru',
  sin: 'si',
  slk: 'sk',
  slo: 'sk',
  slv: 'sl',
  srp: 'sr',
  swe: 'sv',
  tam: 'ta',
  tel: 'te',
  tha: 'th',
  tgl: 'tl',
  tur: 'tr',
  ukr: 'uk',
  urd: 'ur',
  vie: 'vi',
};

const LANGUAGE_NAME_TO_CODE: Record<string, string> = {
  english: 'en',
  hindi: 'hi',
  bengali: 'bn',
  bangla: 'bn',
  spanish: 'es',
  french: 'fr',
  german: 'de',
  italian: 'it',
  portuguese: 'pt',
  russian: 'ru',
  chinese: 'zh',
  mandarin: 'zh',
  japanese: 'ja',
  korean: 'ko',
  arabic: 'ar',
  turkish: 'tr',
  urdu: 'ur',
  tamil: 'ta',
  telugu: 'te',
  marathi: 'mr',
  gujarati: 'gu',
  punjabi: 'pa',
  malayalam: 'ml',
  kannada: 'kn',
  indonesian: 'id',
  vietnamese: 'vi',
  polish: 'pl',
  dutch: 'nl',
  ukrainian: 'uk',
  persian: 'fa',
  farsi: 'fa',
  thai: 'th',
  swedish: 'sv',
  norwegian: 'no',
  danish: 'da',
  finnish: 'fi',
  czech: 'cs',
  greek: 'el',
  hebrew: 'he',
  romanian: 'ro',
  hungarian: 'hu',
  malay: 'ms',
  nepali: 'ne',
};

const LANGUAGE_LABELS: Record<string, string> = {
  af: 'Afrikaans',
  ar: 'Arabic',
  bg: 'Bulgarian',
  bn: 'Bengali',
  ca: 'Catalan',
  cs: 'Czech',
  da: 'Danish',
  de: 'German',
  el: 'Greek',
  en: 'English',
  es: 'Spanish',
  et: 'Estonian',
  fa: 'Persian',
  fi: 'Finnish',
  fr: 'French',
  gu: 'Gujarati',
  he: 'Hebrew',
  hi: 'Hindi',
  hr: 'Croatian',
  hu: 'Hungarian',
  id: 'Indonesian',
  it: 'Italian',
  ja: 'Japanese',
  kn: 'Kannada',
  ko: 'Korean',
  lt: 'Lithuanian',
  lv: 'Latvian',
  ml: 'Malayalam',
  mr: 'Marathi',
  ms: 'Malay',
  nb: 'Norwegian',
  ne: 'Nepali',
  nl: 'Dutch',
  nn: 'Norwegian',
  no: 'Norwegian',
  pa: 'Punjabi',
  pl: 'Polish',
  pt: 'Portuguese',
  ro: 'Romanian',
  ru: 'Russian',
  si: 'Sinhala',
  sk: 'Slovak',
  sl: 'Slovenian',
  sr: 'Serbian',
  sv: 'Swedish',
  ta: 'Tamil',
  te: 'Telugu',
  th: 'Thai',
  tl: 'Filipino',
  tr: 'Turkish',
  uk: 'Ukrainian',
  ur: 'Urdu',
  vi: 'Vietnamese',
  zh: 'Chinese',
};

const UNKNOWN_LANG_TOKENS = new Set([
  '',
  'und',
  'unk',
  'unknown',
  'none',
  'zxx',
  'mul',
  'mis',
]);

/** Generic muxer/encoder track handler names that shouldn't replace a real language label. */
const GENERIC_TRACK_NAMES = new Set([
  'soundhandler',
  'sound media handler',
  'audiohandler',
  'audio',
  'sound',
  'stereo',
  'mono',
  'surround',
  'aac',
  'opus',
  'mp3',
  'vorbis',
  'flac',
  'main',
  'default',
]);

let cachedDisplayNames: Intl.DisplayNames | null | undefined;

function getIntlLanguageDisplayName(code: string): string | null {
  if (cachedDisplayNames === undefined) {
    try {
      cachedDisplayNames =
        typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
          ? new Intl.DisplayNames(['en'], { type: 'language' })
          : null;
    } catch {
      cachedDisplayNames = null;
    }
  }
  if (!cachedDisplayNames) return null;
  try {
    const name = cachedDisplayNames.of(code);
    if (name && name.toLowerCase() !== code.toLowerCase()) {
      return name;
    }
  } catch {
    // invalid subtag
  }
  return null;
}

/**
 * Normalize an ISO 639-1, ISO 639-2/T, ISO 639-2/B, BCP-47 tag (e.g. `en-US`,
 * `eng`, `hin`, `Hindi`) to a canonical lowercase language code (`en`, `hi`),
 * or `undefined` when unknown (`und`, empty, etc.).
 */
export function normalizeAudioLanguage(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().toLowerCase().replace(/_/g, '-');
  if (UNKNOWN_LANG_TOKENS.has(cleaned)) return undefined;

  if (LANGUAGE_NAME_TO_CODE[cleaned]) {
    return LANGUAGE_NAME_TO_CODE[cleaned];
  }

  // Handle BCP-47 tags like "en-us", "pt-br", "zh-hans" -> primary subtag
  const primary = cleaned.split('-')[0];
  if (UNKNOWN_LANG_TOKENS.has(primary)) return undefined;

  if (ISO_639_2_TO_1[primary]) {
    return ISO_639_2_TO_1[primary];
  }
  if (LANGUAGE_NAME_TO_CODE[primary]) {
    return LANGUAGE_NAME_TO_CODE[primary];
  }
  if (/^[a-z]{2,3}$/.test(primary)) {
    return primary;
  }
  return undefined;
}

/**
 * Infer a language code from a track title like `"Hindi (Dubbed)"` or `"English - Original"`
 * when the container omitted the ISO language field (`und`).
 */
function inferLanguageFromTrackName(name: string | null | undefined): string | undefined {
  if (!name) return undefined;
  const trimmed = name.trim().toLowerCase();
  if (LANGUAGE_NAME_TO_CODE[trimmed]) {
    return LANGUAGE_NAME_TO_CODE[trimmed];
  }
  const tokens = trimmed.split(/[\s\-_()[\],./|:]+/).filter(Boolean);
  for (const token of tokens) {
    if (LANGUAGE_NAME_TO_CODE[token]) {
      return LANGUAGE_NAME_TO_CODE[token];
    }
  }
  return undefined;
}

/** Map a normalized language code to a human-readable display name. */
export function getAudioLanguageLabel(code: string | undefined): string | null {
  if (!code) return null;
  const norm = normalizeAudioLanguage(code);
  if (!norm) return null;
  return (
    LANGUAGE_LABELS[norm] ??
    getIntlLanguageDisplayName(norm) ??
    norm.toUpperCase()
  );
}

function isGenericTrackName(name: string | null | undefined): boolean {
  if (!name) return true;
  const lower = name.trim().toLowerCase();
  if (!lower) return true;
  if (GENERIC_TRACK_NAMES.has(lower)) return true;
  if (/^(track|audio|stream)\s*#?\d+$/i.test(lower)) return true;
  return false;
}

function formatChannelHint(channels: number | undefined): string | null {
  if (!channels) return null;
  if (channels === 1) return 'Mono';
  if (channels === 2) return 'Stereo';
  if (channels === 6) return '5.1';
  if (channels === 8) return '7.1';
  return `${channels}ch`;
}

/**
 * Build a clean, non-redundant human label for an audio track.
 */
export function formatAudioTrackLabel(
  language: string | undefined,
  rawName: string | null | undefined,
  oneBasedIndex: number,
): string {
  const langLabel = getAudioLanguageLabel(language);
  const cleanName = rawName?.trim() || '';
  const informativeName = cleanName && !isGenericTrackName(cleanName) ? cleanName : '';

  if (langLabel && informativeName) {
    // Avoid duplicating "English (English)", "Spanish (es)", or "English (eng)"
    const normLang = normalizeAudioLanguage(language);
    if (
      informativeName.toLowerCase() === langLabel.toLowerCase() ||
      (normLang && normalizeAudioLanguage(informativeName) === normLang)
    ) {
      return langLabel;
    }
    if (informativeName.toLowerCase().includes(langLabel.toLowerCase())) {
      return informativeName;
    }
    return `${langLabel} (${informativeName})`;
  }

  if (informativeName) return informativeName;
  if (langLabel) return langLabel;
  return `Audio ${oneBasedIndex}`;
}

/**
 * Ensure no two tracks in a lesson display the exact same label.
 */
function disambiguateTrackLabels(tracks: LessonAudioTrack[]): LessonAudioTrack[] {
  const counts = new Map<string, number>();
  for (const t of tracks) {
    const key = t.label.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const seen = new Map<string, number>();
  return tracks.map((t) => {
    const key = t.label.toLowerCase();
    if ((counts.get(key) ?? 0) <= 1) return t;

    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);

    const chHint = formatChannelHint(t.channels);
    const suffix =
      t.source === 'external'
        ? `External ${occurrence}`
        : chHint
          ? `${chHint} #${occurrence}`
          : `Track ${occurrence}`;
    return { ...t, label: `${t.label} (${suffix})` };
  });
}

export function readGlobalAudioPreference(): AudioTrackPreference | null {
  try {
    const raw = localStorage.getItem(GLOBAL_AUDIO_PREF_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AudioTrackPreference;
    if (!parsed || typeof parsed !== 'object') return null;
    const result: AudioTrackPreference = {};
    if (typeof parsed.language === 'string' && parsed.language.trim()) {
      result.language = normalizeAudioLanguage(parsed.language);
    }
    if (typeof parsed.label === 'string' && parsed.label.trim()) {
      result.label = parsed.label.trim();
    }
    if (typeof parsed.index === 'number' && Number.isInteger(parsed.index) && parsed.index >= 0) {
      result.index = parsed.index;
    }
    return Object.keys(result).length > 0 ? result : null;
  } catch {
    return null;
  }
}

export function saveGlobalAudioPreference(pref: AudioTrackPreference): void {
  try {
    localStorage.setItem(GLOBAL_AUDIO_PREF_KEY, JSON.stringify(pref));
  } catch {
    // storage unavailable
  }
}

/** Build a compact, portable preference object from the track the user chose. */
export function preferenceFromTrack(
  track: LessonAudioTrack,
  trackIndex: number,
): AudioTrackPreference {
  const pref: AudioTrackPreference = { index: trackIndex };
  if (track.language) {
    pref.language = track.language;
  }
  const labelCandidate = track.rawName?.trim() || track.label.trim();
  if (labelCandidate && !/^audio\s+\d+$/i.test(labelCandidate)) {
    pref.label = labelCandidate;
  }
  return pref;
}

function normalizeLabelForMatch(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

/**
 * Pick the best matching audio track for a lesson given the user's persisted
 * audio preference.
 *
 * Priority:
 * 1. Exact language + label match (distinguishes e.g. English Original vs Commentary)
 * 2. Language match (works even when track order is swapped across lessons)
 * 3. Label / rawName match (handles courses whose container tags are `und` but named "Hindi"/"English")
 * 4. Track index fallback when language metadata is absent on the preference or on the lesson's tracks
 * 5. The container's native default track (or first track)
 */
export function pickPreferredAudioTrack(
  tracks: LessonAudioTrack[],
  pref: AudioTrackPreference | null | undefined,
): LessonAudioTrack | null {
  if (tracks.length === 0) return null;
  if (tracks.length === 1) return tracks[0];

  const defaultTrack = tracks.find((t) => t.isNativeDefault) ?? tracks[0];
  if (!pref) return defaultTrack;

  const prefLang = normalizeAudioLanguage(pref.language);
  const prefLabel = normalizeLabelForMatch(pref.label);

  // 1. Exact language + label/rawName match
  if (prefLang && prefLabel) {
    const exact = tracks.find(
      (t) =>
        t.language === prefLang &&
        (normalizeLabelForMatch(t.label) === prefLabel ||
          normalizeLabelForMatch(t.rawName) === prefLabel),
    );
    if (exact) return exact;
  }

  // 2. Language match
  if (prefLang) {
    const byLang = tracks.find((t) => t.language === prefLang);
    if (byLang) return byLang;
  }

  // 3. Label / rawName match
  if (prefLabel) {
    const byLabel = tracks.find(
      (t) =>
        normalizeLabelForMatch(t.label) === prefLabel ||
        normalizeLabelForMatch(t.rawName) === prefLabel,
    );
    if (byLabel) return byLabel;
  }

  // 4. Index fallback when language metadata is missing on either side
  const anyTrackHasLanguage = tracks.some((t) => Boolean(t.language));
  if (
    typeof pref.index === 'number' &&
    pref.index >= 0 &&
    pref.index < tracks.length &&
    (!prefLang || !anyTrackHasLanguage)
  ) {
    return tracks[pref.index];
  }

  // 5. Fallback to container default
  return defaultTrack;
}

const INSPECT_FORMATS = [MP4, QTFF, MATROSKA, WEBM, OGG];

/**
 * Fast header-only inspection of embedded audio tracks in MP4, M4V, MOV, MKV,
 * WebM, or OGV files using Mediabunny's random-access `BlobSource`.
 * Never throws: returns `[]` if the file cannot be parsed.
 */
export async function inspectEmbeddedAudioTracks(
  file: Blob,
): Promise<LessonAudioTrack[]> {
  const input = new Input({
    source: new BlobSource(file),
    formats: INSPECT_FORMATS,
  });

  try {
    const rawTracks = await input.getAudioTracks();
    if (rawTracks.length === 0) return [];

    const details = await Promise.all(
      rawTracks.map(async (track, idx) => {
        const [rawLang, rawName, disposition, codec, channels, sampleRate] =
          await Promise.all([
            track.getLanguageCode().catch(() => 'und'),
            track.getName().catch(() => null),
            track.getDisposition().catch(() => ({
              default: false,
              primary: false,
            })),
            track.getCodec().catch(() => null),
            track.getNumberOfChannels().catch(() => undefined),
            track.getSampleRate().catch(() => undefined),
          ]);

        const language =
          normalizeAudioLanguage(rawLang) ?? inferLanguageFromTrackName(rawName);
        const label = formatAudioTrackLabel(language, rawName, idx + 1);

        return {
          track,
          idx,
          language,
          rawName: rawName?.trim() || undefined,
          label,
          isMarkedDefault: Boolean(disposition.default || disposition.primary),
          codec,
          channels,
          sampleRate,
        };
      }),
    );

    // Match Chromium/browser demuxer selection: first track flagged default, else track 0.
    const defaultIdx = details.findIndex((d) => d.isMarkedDefault);
    const nativeDefaultIdx = defaultIdx >= 0 ? defaultIdx : 0;

    const tracks: LessonAudioTrack[] = details.map((d) => ({
      id: `embedded-${d.track.id}`,
      source: 'embedded',
      embeddedIndex: d.idx,
      containerTrackId: d.track.id,
      language: d.language,
      rawName: d.rawName,
      label: d.label,
      isNativeDefault: d.idx === nativeDefaultIdx,
      codec: d.codec,
      channels: d.channels,
      sampleRate: d.sampleRate,
    }));

    return disambiguateTrackLabels(tracks);
  } catch {
    return [];
  } finally {
    input.dispose();
  }
}

/**
 * Combine embedded container audio tracks with any sidecar audio files paired
 * with the lesson (e.g. `01_Intro.hi.m4a`).
 */
export function buildLessonAudioTracks(
  embeddedTracks: LessonAudioTrack[],
  externalFiles?: ExternalAudioInfo[],
): LessonAudioTrack[] {
  if (!externalFiles || externalFiles.length === 0) {
    return embeddedTracks;
  }

  // If container inspection returned nothing (e.g. unsupported container header)
  // but external audio files exist, synthesize a placeholder for the video's
  // built-in audio track so the user can always switch back to it.
  const baseTracks: LessonAudioTrack[] =
    embeddedTracks.length > 0
      ? [...embeddedTracks]
      : [
          {
            id: 'embedded-default',
            source: 'embedded',
            embeddedIndex: 0,
            label: 'Default',
            isNativeDefault: true,
          },
        ];

  const externalTracks: LessonAudioTrack[] = externalFiles.map((ext, i) => {
    const language =
      normalizeAudioLanguage(ext.language) ??
      inferLanguageFromTrackName(ext.language);
    const label = formatAudioTrackLabel(
      language,
      ext.language,
      baseTracks.length + i + 1,
    );
    return {
      id: `external-${ext.fileName}`,
      source: 'external',
      fileHandle: ext.fileHandle,
      language,
      rawName: ext.language,
      label,
      isNativeDefault: false,
    };
  });

  return disambiguateTrackLabels([...baseTracks, ...externalTracks]);
}

function browserCanPlayAudioMime(mime: string): boolean {
  if (typeof document === 'undefined') return true;
  try {
    const el = document.createElement('audio');
    return el.canPlayType(mime) !== '';
  } catch {
    return true;
  }
}

interface OutputFormatChoice {
  format: OutputFormat;
  mimeType: string;
}

function chooseLosslessOutputFormat(codec: AudioCodec | null): OutputFormatChoice | null {
  if (!codec) return null;

  switch (codec) {
    case 'aac':
      return {
        format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
        mimeType: 'audio/mp4',
      };
    case 'opus':
      // WebM/Opus is universal in Chrome/Edge/Firefox; use MP4/Opus on Safari
      // where WebM isn't supported. Fall back to WebM (never Ogg, which requires
      // OpusHead description bytes) when canPlayType is unavailable/stubbed.
      if (browserCanPlayAudioMime('audio/webm; codecs="opus"')) {
        return { format: new WebMOutputFormat(), mimeType: 'audio/webm' };
      }
      if (browserCanPlayAudioMime('audio/mp4; codecs="opus"')) {
        return {
          format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
          mimeType: 'audio/mp4',
        };
      }
      return { format: new WebMOutputFormat(), mimeType: 'audio/webm' };
    case 'vorbis':
      if (browserCanPlayAudioMime('audio/webm; codecs="vorbis"')) {
        return { format: new WebMOutputFormat(), mimeType: 'audio/webm' };
      }
      if (browserCanPlayAudioMime('audio/ogg; codecs="vorbis"')) {
        return { format: new OggOutputFormat(), mimeType: 'audio/ogg' };
      }
      return { format: new WebMOutputFormat(), mimeType: 'audio/webm' };
    case 'mp3':
      return { format: new Mp3OutputFormat(), mimeType: 'audio/mpeg' };
    case 'flac':
      if (browserCanPlayAudioMime('audio/flac')) {
        return { format: new FlacOutputFormat(), mimeType: 'audio/flac' };
      }
      return {
        format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
        mimeType: 'audio/mp4',
      };
    case 'pcm-u8':
    case 'pcm-s16':
    case 'pcm-s24':
    case 'pcm-s32':
    case 'pcm-f32':
    case 'pcm-f64':
    case 'ulaw':
    case 'alaw':
      return { format: new WavOutputFormat(), mimeType: 'audio/wav' };
    case 'ac3':
      if (browserCanPlayAudioMime('audio/mp4; codecs="ac-3"')) {
        return {
          format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
          mimeType: 'audio/mp4',
        };
      }
      return null;
    case 'eac3':
      if (browserCanPlayAudioMime('audio/mp4; codecs="ec-3"')) {
        return {
          format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
          mimeType: 'audio/mp4',
        };
      }
      return null;
    default:
      // Unsupported codecs like DTS, TrueHD, or big-endian PCM not directly playable
      return null;
  }
}

/**
 * Losslessly demux and remux a single embedded audio track from a local video
 * file into a standalone audio-only Blob URL playable by `<audio>`.
 *
 * Copies encoded packets directly (zero transcoding, zero video bytes read on MP4).
 * Shifts positive track start delays to t=0 and returns `timeOffset` so the
 * audio sync controller aligns playback deterministically across all containers.
 */
export async function extractEmbeddedAudioTrack(
  file: Blob,
  containerTrackId: number,
  signal?: AbortSignal,
): Promise<ExtractedAudioResult> {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const input = new Input({
    source: new BlobSource(file),
    formats: INSPECT_FORMATS,
  });

  let output: Output | null = null;

  try {
    const audioTracks = await input.getAudioTracks();
    const track = audioTracks.find((t) => t.id === containerTrackId);
    if (!track) {
      throw new Error(`Audio track ${containerTrackId} not found in file.`);
    }

    const codec = await track.getCodec();
    const choice = chooseLosslessOutputFormat(codec);
    if (!choice || !codec) {
      throw new UnsupportedAudioCodecError(codec);
    }

    const decoderConfig = await track.getDecoderConfig();
    const firstTs = await track.getFirstTimestamp().catch(() => 0);
    // Normalize genuine positive audio delays (> 50ms) to t=0 so `<audio>`
    // never suffers from container-specific edit-list quirks.
    const timeOffset = Number.isFinite(firstTs) && firstTs > 0.05 ? firstTs : 0;

    const target = new BufferTarget();
    output = new Output({ format: choice.format, target });
    const packetSource = new EncodedAudioPacketSource(codec);
    output.addAudioTrack(packetSource);
    await output.start();

    const sink = new EncodedPacketSink(track);
    let isFirst = true;
    let lastTimestamp = -Infinity;

    for await (const packet of sink.packets()) {
      if (signal?.aborted) {
        await output.cancel();
        throw new DOMException('Aborted', 'AbortError');
      }

      let ts = timeOffset > 0 ? packet.timestamp - timeOffset : packet.timestamp;
      if (ts < lastTimestamp) {
        ts = lastTimestamp;
      }
      lastTimestamp = ts;

      const outPacket =
        ts !== packet.timestamp ? packet.clone({ timestamp: ts }) : packet;

      if (isFirst) {
        await packetSource.add(
          outPacket,
          decoderConfig ? { decoderConfig } : undefined,
        );
        isFirst = false;
      } else {
        await packetSource.add(outPacket);
      }
    }

    if (signal?.aborted) {
      await output.cancel();
      throw new DOMException('Aborted', 'AbortError');
    }

    packetSource.close();
    await output.finalize();

    if (!target.buffer || target.buffer.byteLength === 0) {
      throw new Error('Extracted audio track contained no audio data.');
    }

    const blob = new Blob([target.buffer], { type: choice.mimeType });
    return {
      url: URL.createObjectURL(blob),
      timeOffset,
      mimeType: choice.mimeType,
    };
  } catch (err) {
    if (output) {
      await output.cancel().catch(() => {});
    }
    throw err;
  } finally {
    input.dispose();
  }
}
