import {
  EXPEDITE_RETURN_LIMIT,
  GAME_BREAK_MS,
  isGameOver,
  TIMEOUT_MS,
  canRequestTimeout,
  expediteAllowed,
  expediteDue,
  other,
  reduce,
} from '../rules/engine';
import type {
  BestOf,
  MatchConfig,
  MatchEvent,
  MatchState,
  PlayerIndex,
  PointSource,
} from '../rules/types';
import { Announcer } from '../audio/tts';
import { DEFAULT_VOCAB, VoiceScorer, formatPhrases, parsePhrases } from '../audio/stt';
import type { Side, VoiceCommand, Vocabulary } from '../audio/stt';
import * as store from '../store';
import { createWakeLock } from '../wakelock';
import { createUpdater } from '../pwa';
import { DEFAULT_MEDIA_MAP, MEDIA_BINDING_LABELS, MediaKeyScorer } from '../audio/mediakeys';
import { DEFAULT_SWIPE_MAP, SWIPE_ACTION_LABELS, SWIPE_DIR_LABELS, readSwipe } from './swipe';
import type { SwipeAction, SwipeDir } from './swipe';
import type { MediaKeyBinding, MediaKeyResult, MediaKeyRole } from '../audio/mediakeys';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`找不到元素 #${id}`);
  return el as T;
};

const BEST_OF_LABEL: Record<BestOf, string> = {
  3: '三局兩勝',
  5: '五局三勝',
  7: '七局四勝',
};

/** 自訂指令欄位與 Vocabulary 欄位的對應。 */
const VOCAB_FIELDS: [keyof Vocabulary, string][] = [
  ['left', 'vocLeft'],
  ['right', 'vocRight'],
  ['undo', 'vocUndo'],
  ['timeout', 'vocTimeout'],
  ['point', 'vocPoint'],
];

/** 雙擊判定的時間窗。太長會把連續得分誤判成雙擊，太短則不好按。 */
const DOUBLE_TAP_MS = 260;

/** 四個滑動方向各自對應到設定面板裡的哪一個下拉選單。 */
const SWIPE_FIELDS: [SwipeDir, string][] = [
  ['left', 'swipeLeft'],
  ['right', 'swipeRight'],
  ['up', 'swipeUp'],
  ['down', 'swipeDown'],
];

/** 三個可指派角色對應到設定畫面的下拉選單。 */
/** 診斷用：把送進來的動作名稱講成人話。 */
const MEDIA_ACTION_LABELS: Record<string, string> = {
  previoustrack: '上一首',
  nexttrack: '下一首',
  play: '播放',
  pause: '暫停',
  seekbackward: '倒轉',
  seekforward: '快轉',
};

/** 診斷用：這一發有沒有真的算成一次操作。 */
const MEDIA_RESULT_MARKS: Record<MediaKeyResult, string> = {
  ok: '✓',
  unset: '（未指派）',
};

const MAP_FIELDS: [MediaKeyRole, string][] = [
  ['left', 'mapLeft'],
  ['right', 'mapRight'],
  ['undo', 'mapUndo'],
];

interface ModalAction {
  label: string;
  accent?: boolean;
  danger?: boolean;
  /** 按 Esc 等同按下這顆。倒數這類不該被略過的對話框就不給。 */
  dismiss?: boolean;
  onClick: () => void;
}

export class App {
  private config: MatchConfig = {
    players: ['選手 A', '選手 B'],
    bestOf: 5,
    firstServer: 0,
    startingEnd: 0,
  };

  private events: MatchEvent[] = [];
  private redoStack: MatchEvent[] = [];
  private state: MatchState = reduce(this.config, []);

  /** 輪換發球法的接發方回擊板數（屬於當下這一個回合，不進事件記錄）。 */
  private rally = 0;

  /** 本局已進行時間，供 2.15.1 的 10 分鐘判定使用；暫停期間不計。 */
  private elapsedBase = 0;
  private runningSince: number | null = null;
  private tickHandle = 0;
  private bannerTimer = 0;
  private toastTimer = 0;
  private countdownHandle = 0;
  private expeditePromptedForGame = -1;

  /** 上次使用的選項，與賽事記錄分開保存。 */
  private prefs: store.Prefs = store.loadPrefs();

  private readonly announcer = new Announcer();
  private readonly voice: VoiceScorer;
  private readonly wake = createWakeLock();
  private readonly updater = createUpdater();
  private readonly mediaKeys: MediaKeyScorer;
  /** 上一次經由滑動或耳機按鍵加分的時間，用來擋重複觸發。 */
  private lastInputAt = 0;
  /** 最近的媒體事件時間軸，設定面板的診斷用。 */
  private readonly mediaLog: { label: string; at: number }[] = [];
  /** 新版已下載但比賽正在進行，等回到首頁再套用。 */
  private updateDeferred = false;

  constructor() {
    this.voice = new VoiceScorer({
      getNames: () => this.config.players,
      getVocab: () => this.prefs.vocab,
      onCommand: (cmd, transcript) => this.onVoiceCommand(cmd, transcript),
      // 偏好只在「使用者自己按了開關」與「權限被拒絕」時才寫回。
      // 結束對局會呼叫 voice.stop()，那是收拾場面、不是使用者關掉它 ——
      // 之前在這裡寫偏好，等於每打完一場就把自動開啟的設定清掉一次。
      onStatus: ({ message }) => {
        this.renderVoiceState();
        if (message) this.toast(message);
      },
    });

    this.mediaKeys = new MediaKeyScorer({
      getMap: () => this.prefs.mediaMap,
      onKey: (action, result) =>
        this.logMediaEvent(`${MEDIA_ACTION_LABELS[action] ?? action}${MEDIA_RESULT_MARKS[result]}`),
      onNote: (note) => this.logMediaEvent(`〔${note}〕`),
      onAction: (role, viaDoubleTap) => {
        if (role === 'undo') {
          // 連按兩下認出來的復原不受間隔限制，那兩下本來就要靠得很近。
          if (!this.passesGap(viaDoubleTap)) return;
          this.undoByGesture();
          return;
        }
        if (!this.passesGap()) return;
        // 跟著選手：不管這一局站在哪一邊，左鍵永遠加給選手 A、右鍵加給選手 B。
        // 跟著位置：加畫面上那一半邊的分，換邊之後就換成加給另一位。
        if (this.prefs.mediaFollow === 'player') {
          this.addPointTo(role === 'left' ? 0 : 1, 'tap');
        } else {
          this.addPoint(role);
        }
      },
      onStatus: ({ message }) => {
        this.renderVoiceState();
        if (message) this.toast(message);
      },
    });

    // 播報期間關閉收音，否則播報聲會被自己聽成指令。
    this.announcer.onSpeakingChange = (speaking) => {
      if (speaking) {
        this.voice.pause();
        this.logMediaEvent('〔播報開始〕');
      } else {
        this.logMediaEvent('〔播報結束〕');
        this.voice.resume();
        // 播報會短暫搶走音訊焦點，回來要把 media session 重新宣告一次 ——
        // 只是「循環還在播」不夠，系統可能仍把耳機按鍵送給剛播完的那個，
        // 症狀是第一下沒反應、第二下才計分。
        this.mediaKeys.keepAlive();
      }
    };

    this.announcer.enabled = this.prefs.tts;
    this.announcer.rate = this.prefs.rate;
    this.announcer.setVoice(this.prefs.voiceURI);
    // 語音清單是非同步載入的，載完要重繪下拉選單。
    this.announcer.onVoicesChanged = () => {
      this.renderVoiceOptions();
      if (!$('settings').hidden) this.renderVoiceDiag();
    };

    this.updater.onChange = () => this.onUpdateState();

    // 送出了卻沒出聲：Android 上多半是沒裝中文語音。講出原因，
    // 不要讓使用者對著沉默的板子猜。
    this.announcer.onFailure = (reason) => {
      this.toast(reason);
      if (!$('settings').hidden) this.renderVoiceDiag();
    };

    // 讀回來時可能剛套用過新版預設（例如語音計分改為預設開啟），
    // 存一次讓 schema 定下來，之後就不會再被覆蓋。
    store.savePrefs(this.prefs);

    $('setupVersion').textContent = __BUILD_ID__;
    this.applyServeStyle();
    $('btnTtsQuick').addEventListener('click', () => this.toggleTts());
    $('btnSttQuick').addEventListener('click', () => this.toggleStt());
    $('btnMediaKeysQuick').addEventListener('click', () => void this.toggleMediaKeys());
    if (!this.voice.supported) $<HTMLButtonElement>('btnSttQuick').disabled = true;
    if (!this.mediaKeys.supported) $<HTMLButtonElement>('btnMediaKeysQuick').disabled = true;

    this.bindSetup();
    this.bindBoard();
    this.bindSettings();
    this.renderVoiceState();
  }

  // ── 設定畫面 ────────────────────────────────────────────

  private bindSetup(): void {
    bindSegmented('inBestOf');
    bindSegmented('inFirstServer');
    bindSegmented('inStartingEnd');

    const syncNames = () => {
      const a = ($('inNameA') as HTMLInputElement).value.trim() || '選手 A';
      const b = ($('inNameB') as HTMLInputElement).value.trim() || '選手 B';
      const [btnA, btnB] = [...$('inFirstServer').querySelectorAll('button')];
      if (btnA) btnA.textContent = a;
      if (btnB) btnB.textContent = b;
      const legend = $('inStartingEnd').previousElementSibling;
      if (legend) legend.textContent = `第一局 — ${a} 站在`;
    };
    // 以上次使用的選項預填，省去每場重打
    ($('inNameA') as HTMLInputElement).value = this.prefs.players[0];
    ($('inNameB') as HTMLInputElement).value = this.prefs.players[1];
    setSegValue('inBestOf', String(this.prefs.bestOf));
    setSegValue('inFirstServer', String(this.prefs.firstServer));
    setSegValue('inStartingEnd', String(this.prefs.startingEnd));
    syncNames();

    $('btnSettingsSetup').addEventListener('click', () => this.openSettings());

    $('inNameA').addEventListener('input', syncNames);
    $('inNameB').addEventListener('input', syncNames);

    const saved = store.load();
    if (saved && saved.events.length > 0) {
      const btn = $('btnResume');
      btn.hidden = false;
      btn.addEventListener('click', () => {
        this.config = saved.config;
        this.events = saved.events;
        this.redoStack = [];
        this.enterBoard(false);
      });
      $('setupHint').textContent = `偵測到未完成的比賽（${new Date(saved.savedAt).toLocaleString('zh-TW')}）。`;
    }

    const start = () => {
      this.config = {
        players: [
          ($('inNameA') as HTMLInputElement).value.trim() || '選手 A',
          ($('inNameB') as HTMLInputElement).value.trim() || '選手 B',
        ],
        bestOf: Number(segValue('inBestOf')) as BestOf,
        firstServer: Number(segValue('inFirstServer')) as PlayerIndex,
        startingEnd: Number(segValue('inStartingEnd')) as PlayerIndex,
      };
      this.prefs = {
        ...this.prefs,
        players: this.config.players,
        bestOf: this.config.bestOf,
        firstServer: this.config.firstServer,
        startingEnd: this.config.startingEnd,
      };
      store.savePrefs(this.prefs);

      this.events = [];
      this.redoStack = [];
      this.enterBoard(true);
    };

    $('btnStart').addEventListener('click', () => {
      // 新比賽會蓋掉上一場的記錄，而且「繼續上一場」就在旁邊，先問過再清。
      if ($('btnResume').hidden || !saved || reduce(saved.config, saved.events).matchOver) {
        start();
        return;
      }
      this.showModal('放棄未完成的比賽？', '開始新比賽會清除上一場的記錄，且無法復原。', [
        {
          label: '清除並開始',
          danger: true,
          onClick: () => {
            this.closeModal();
            start();
          },
        },
        { label: '取消', accent: true, dismiss: true, onClick: () => this.closeModal() },
      ]);
    });
  }

  private enterBoard(announceStart: boolean): void {
    // 必須在使用者手勢中解鎖，否則 iOS 之後都不會發聲。
    this.announcer.unlock();
    this.wake.request();

    $('setup').hidden = true;
    $('board').hidden = false;

    // 全螢幕是兩件事的前提：Android 只有在全螢幕或已安裝的 PWA 才會把畫面
    // 畫進鏡頭挖孔區，否則系統一律補上黑邊；orientation.lock() 也多半要求
    // 全螢幕。這裡仍在「開始比賽」的使用者手勢中，失敗就靜默略過。
    // 使用者關掉自動全螢幕時只試著鎖方向，不去觸發瀏覽器的退出提示。
    void enterFullscreenAndLock(this.prefs.autoFullscreen);

    this.state = reduce(this.config, this.events);
    this.expeditePromptedForGame = -1;
    this.resetGameClock();
    this.render();
    this.calibrateScoreCentering();
    this.persist();

    if (this.tickHandle === 0) {
      this.tickHandle = window.setInterval(() => this.tick(), 250);
    }

    if (announceStart) {
      this.announcer.say(
        `比賽開始，${BEST_OF_LABEL[this.config.bestOf]}，${this.config.players[this.state.server]} 發球`,
      );
    }
    if (!this.voice.supported) {
      ($('swStt') as HTMLButtonElement).disabled = true;
      $('sttHint').textContent = '這個瀏覽器不支援語音辨識（Firefox 尚未支援）。';
    } else if (this.prefs.stt) {
      // 沿用上次的選擇；瀏覽器仍會另外詢問麥克風權限。
      this.voice.start();
    }

    // 仍在「開始比賽 / 繼續上一場」的使用者手勢中 —— 取得媒體控制權必須
    // 在手勢裡，錯過這一下播放就會被自動播放政策擋下。
    if (this.prefs.mediaKeys) void this.mediaKeys.enable();
  }

  // ── 記分畫面 ────────────────────────────────────────────

  private bindBoard(): void {
    this.bindCourt($('courtL'), 'left');
    this.bindCourt($('courtR'), 'right');
    this.bindGamesPanel();
    this.bindSwipe();

    $('btnToL').addEventListener('click', (e) => {
      e.stopPropagation();
      this.requestTimeout('left');
    });
    $('btnToR').addEventListener('click', (e) => {
      e.stopPropagation();
      this.requestTimeout('right');
    });

    $('btnUndo').addEventListener('click', () => this.undo());
    $('btnRedo').addEventListener('click', () => this.redo());
    $('btnSettings').addEventListener('click', () => this.openSettings());
    $('btnEnd').addEventListener('click', () => this.confirmNewMatch());

    $('btnRally').addEventListener('click', () => this.bumpRally());
    $('btnRallyReset').addEventListener('click', () => {
      this.rally = 0;
      this.render();
    });

    window.addEventListener('keydown', (e) => {
      if ($('board').hidden || !$('modal').hidden || !$('settings').hidden) return;
      const map: Record<string, () => void> = {
        ArrowLeft: () => this.addPoint('left'),
        ArrowRight: () => this.addPoint('right'),
        z: () => this.undo(),
        y: () => this.redo(),
        ' ': () => this.bumpRally(),
      };
      const fn = map[e.key] ?? map[e.key.toLowerCase()];
      if (fn) {
        e.preventDefault();
        fn();
      }
    });
  }

  // ── 設定面板 ────────────────────────────────────────────

  private bindSettings(): void {
    $('swTts').addEventListener('click', () => this.toggleTts());
    $('swStt').addEventListener('click', () => this.toggleStt());
    $('swMediaKeys').addEventListener('click', () => void this.toggleMediaKeys());

    $('swSwipe').addEventListener('click', () => {
      this.prefs.swipe = !this.prefs.swipe;
      store.savePrefs(this.prefs);
      this.renderSwipeMap();
    });

    for (const [dir, id] of SWIPE_FIELDS) {
      $(id).addEventListener('change', () => {
        this.prefs.swipeMap = {
          ...this.prefs.swipeMap,
          [dir]: $<HTMLSelectElement>(id).value as SwipeAction,
        };
        store.savePrefs(this.prefs);
      });
    }

    $('swipeFollow').addEventListener('change', () => {
      this.prefs.swipeFollow = $<HTMLSelectElement>('swipeFollow').value === 'player' ? 'player' : 'side';
      store.savePrefs(this.prefs);
      this.renderSwipeMap();
    });

    $('btnSwipeReset').addEventListener('click', () => {
      this.prefs.swipeMap = { ...DEFAULT_SWIPE_MAP };
      store.savePrefs(this.prefs);
      this.renderSwipeMap();
      this.toast('已還原預設手勢');
    });

    $('rngInputGap').addEventListener('input', () => {
      this.prefs.inputGap = Number(($('rngInputGap') as HTMLInputElement).value);
      $('inputGapVal').textContent = formatGap(this.prefs.inputGap);
    });
    $('rngInputGap').addEventListener('change', () => store.savePrefs(this.prefs));

    $('swAutoFs').addEventListener('click', () => {
      this.prefs.autoFullscreen = !this.prefs.autoFullscreen;
      store.savePrefs(this.prefs);
      $('swAutoFs').setAttribute('aria-checked', String(this.prefs.autoFullscreen));
    });

    $('swServeBar').addEventListener('click', () => {
      this.prefs.serveBar = !this.prefs.serveBar;
      store.savePrefs(this.prefs);
      this.applyServeStyle();
    });

    for (const [role, id] of MAP_FIELDS) {
      $(id).addEventListener('change', () => {
        this.assignMediaKey(role, $<HTMLSelectElement>(id).value as MediaKeyBinding);
      });
    }
    $('mapFollow').addEventListener('change', () => {
      this.prefs.mediaFollow = $<HTMLSelectElement>('mapFollow').value === 'player' ? 'player' : 'side';
      store.savePrefs(this.prefs);
      this.renderMediaMap();
    });

    $('btnMapReset').addEventListener('click', () => {
      this.prefs.mediaMap = { ...DEFAULT_MEDIA_MAP };
      store.savePrefs(this.prefs);
      this.mediaKeys.refresh();
      this.renderMediaMap();
      this.toast('已還原預設對應');
    });
    this.bindVoiceSettings();
  }

  /** 播報開關。設定面板與首頁的快速鍵共用。 */
  private toggleTts(): void {
    this.announcer.enabled = !this.announcer.enabled;
    if (this.announcer.enabled) this.announcer.unlock();
    else this.announcer.cancel();
    this.prefs.tts = this.announcer.enabled;
    store.savePrefs(this.prefs);
    this.renderVoiceState();
  }

  /** 語音計分開關。設定面板與首頁的快速鍵共用。 */
  private toggleStt(): void {
    // 借這一下使用者手勢解鎖 iOS 的語音合成。
    this.announcer.unlock();

    // 首頁只切換偏好，收音等進入比賽才開始 —— 否則光是設定選手名字的時間
    // 就會一直聽到麥克風的提示音。
    if ($('board').hidden) {
      this.prefs.stt = !this.prefs.stt;
      store.savePrefs(this.prefs);
      this.renderVoiceState();
      return;
    }

    const turningOn = !this.voice.active;
    this.voice.toggle();
    this.prefs.stt = this.voice.active;
    store.savePrefs(this.prefs);
    // 行動裝置的辨識服務靜音幾秒就自行結束，每次重啟系統都會播提示音。
    // 這無法從網頁端關掉，講清楚比讓使用者以為壞掉好。
    if (turningOn && this.voice.active && window.matchMedia('(pointer: coarse)').matches) {
      this.toast('行動裝置每次重新收音會有系統提示音，屬正常現象');
    }
  }

  private bindVoiceSettings(): void {
    $('selVoice').addEventListener('change', () => {
      const uri = ($('selVoice') as HTMLSelectElement).value;
      this.announcer.setVoice(uri);
      this.prefs.voiceURI = this.announcer.voiceURI;
      store.savePrefs(this.prefs);
      this.renderVoiceOptions();
      this.renderVoiceDiag();
      this.previewAnnouncement();
    });

    $('rngRate').addEventListener('input', () => {
      this.announcer.rate = Number(($('rngRate') as HTMLInputElement).value);
      $('rateVal').textContent = `${this.announcer.rate.toFixed(2)}×`;
    });

    $('rngRate').addEventListener('change', () => {
      this.prefs.rate = this.announcer.rate;
      store.savePrefs(this.prefs);
      this.previewAnnouncement();
    });

    $('btnPreview').addEventListener('click', () => {
      this.announcer.unlock();
      this.previewAnnouncement();
    });

    for (const [key, id] of VOCAB_FIELDS) {
      $(id).addEventListener('change', () => {
        const raw = ($(id) as HTMLInputElement).value;
        const words = parsePhrases(raw);
        // 清空等同於還原該類別的預設值，避免整組指令失效。
        this.prefs.vocab = { ...this.prefs.vocab, [key]: words.length > 0 ? words : [...DEFAULT_VOCAB[key]] };
        store.savePrefs(this.prefs);
        this.renderVocabFields();
      });
    }

    $('btnVocabReset').addEventListener('click', () => {
      this.prefs.vocab = { ...DEFAULT_VOCAB };
      store.savePrefs(this.prefs);
      this.renderVocabFields();
      this.toast('已還原預設指令');
    });

    $('btnVoiceTest').addEventListener('click', () => {
      const btn = $<HTMLButtonElement>('btnVoiceTest');
      btn.disabled = true;
      btn.textContent = '診斷中…';
      $('voiceDiag').textContent = '正在依序測試三種送法，會聽到三聲「測試」…';
      void this.announcer.selfTest().then((report) => {
        btn.disabled = false;
        btn.textContent = '語音引擎診斷';
        $('voiceDiag').textContent = report;
      });
    });

    $('setUpdate').addEventListener('click', () => {
      if (this.updater.ready) {
        this.updater.apply();
        return;
      }
      void this.updater.check(true).then((sent) => {
        if (!sent) this.toast('目前無法連線檢查，稍後會自動再試');
        else if (!this.updater.ready) this.toast('已是最新版本');
      });
    });

    $('setFullscreen').addEventListener('click', async () => {
      try {
        if (!document.fullscreenElement && !launchedFullscreen()) {
          await document.documentElement.requestFullscreen();
        }
        const locked = await lockLandscape();
        this.closeSettings();
        if (!locked) this.toast('這個瀏覽器不支援鎖定方向，請手動轉為橫向');
      } catch {
        this.toast('無法進入全螢幕，請手動轉為橫向');
      }
    });

    $('setExpedite').addEventListener('click', () => {
      this.closeSettings();
      this.openExpediteDialog(false);
    });

    $('setNew').addEventListener('click', () => {
      this.closeSettings();
      this.confirmNewMatch();
    });

    $('setClose').addEventListener('click', () => this.closeSettings());

    // 點背景關閉，符合一般對話框的預期
    $('settings').addEventListener('click', (e) => {
      if (e.target === $('settings')) this.closeSettings();
    });

    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!$('modal').hidden) $('modalActions').querySelector<HTMLButtonElement>('[data-dismiss]')?.click();
      else if (!$('settings').hidden) this.closeSettings();
    });
  }

  private openSettings(): void {
    // 首頁也能開設定，但比賽相關的項目此時無意義，一律隱藏。
    const inMatch = !$('board').hidden;
    $('matchActions').hidden = !inMatch;
    $('setMeta').hidden = !inMatch;
    if (inMatch) this.renderSettings();

    this.renderVoiceState();
    this.renderVoiceOptions();
    this.renderVoiceDiag();
    this.renderMediaMap();
    this.renderMediaDiag();
    this.renderSwipeMap();
    this.renderVocabFields();
    this.renderUpdateRow();
    ($('rngRate') as HTMLInputElement).value = String(this.announcer.rate);
    $('rateVal').textContent = `${this.announcer.rate.toFixed(2)}×`;
    ($('rngInputGap') as HTMLInputElement).value = String(this.prefs.inputGap);
    $('inputGapVal').textContent = formatGap(this.prefs.inputGap);
    $('swAutoFs').setAttribute('aria-checked', String(this.prefs.autoFullscreen));
    $('settings').hidden = false;
  }

  /**
   * 數字的墨跡在字框裡天生偏下 —— 字型的 ascender 比 descender 高，
   * 而數字沒有下伸部，所以下方永遠空一截。這裡用 canvas 量出該字型的
   * 實際 metrics，換算成 em 寫進 --score-nudge，讓比分在球權外框裡真正置中。
   * 字型換了（例如裝置沒有 Inter 而回退到系統中文字體）也會自動修正。
   */
  private calibrateScoreCentering(): void {
    const el = $('scoreL');
    const cs = getComputedStyle(el);
    const size = parseFloat(cs.fontSize);
    if (!size) return;

    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) return;
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const m = ctx.measureText('0');

    const fontAsc = m.fontBoundingBoxAscent;
    const fontDesc = m.fontBoundingBoxDescent;
    const inkAsc = m.actualBoundingBoxAscent;
    const inkDesc = m.actualBoundingBoxDescent;
    if (![fontAsc, fontDesc, inkAsc, inkDesc].every((v) => typeof v === 'number' && isFinite(v))) {
      return;
    }

    // 墨跡中心相對於字框中心的偏移量（正值代表偏下）。
    const offset = (fontAsc - fontDesc - (inkAsc - inkDesc)) / 2;
    document.documentElement.style.setProperty('--score-nudge', `${offset / size}em`);
  }

  /**
   * 有新版可用時的處理。
   *
   * 套用等於重新載入頁面 —— 在首頁就直接換掉，比賽中一律先擱著，
   * 等這一場結束回到首頁再套用，不會把人從比分畫面踢走。
   */
  private onUpdateState(): void {
    this.renderUpdateRow();
    if (!this.updater.ready || this.updateDeferred) return;

    if ($('board').hidden) {
      this.updater.apply();
      return;
    }
    this.updateDeferred = true;
    this.toast('已下載新版本，這場結束後會自動更新');
  }

  private renderUpdateRow(): void {
    const btn = $<HTMLButtonElement>('setUpdate');
    const note = $('updateNote');
    const version = `版本 ${__BUILD_ID__}`;

    if (!this.updater.supported) {
      btn.hidden = true;
      note.textContent = `${version}（這個瀏覽器不支援離線更新）`;
      return;
    }
    btn.hidden = false;
    btn.disabled = this.updater.checking;

    if (this.updater.ready) {
      btn.textContent = '立即更新並重新載入';
      note.textContent = `${version} · 已下載新版本`;
    } else if (this.updater.checking) {
      btn.textContent = '檢查中…';
      note.textContent = version;
    } else {
      btn.textContent = '檢查更新';
      const at = this.updater.lastCheckedAt;
      note.textContent = at === 0 ? version : `${version} · 已是最新（${formatClock2(at)} 檢查）`;
    }
  }

  /** 面板開著時每次比分變動都要同步，因為復原／重做現在也在裡面。 */
  private renderSettings(): void {
    const s = this.state;
    $('setMeta').textContent =
      `${BEST_OF_LABEL[this.config.bestOf]} · ${this.config.players[0]} vs ${this.config.players[1]}` +
      ` · 第 ${s.gameIndex + 1} 局 · 局數 ${s.gamesWon[0]} : ${s.gamesWon[1]}`;
    ($('setExpedite') as HTMLButtonElement).disabled = !expediteAllowed(s);
    ($('btnUndo') as HTMLButtonElement).disabled = this.events.length === 0;
    ($('btnRedo') as HTMLButtonElement).disabled = this.redoStack.length === 0;
  }

  private closeSettings(): void {
    $('settings').hidden = true;
  }

  /** 播報／辨識的狀態同時反映在頂列指示燈與設定面板的開關上。 */
  private renderVoiceState(): void {
    const tts = this.announcer.enabled;
    // 首頁還沒開始收音，顯示的是「進比賽後要不要開」的意向。
    const stt = $('board').hidden ? this.prefs.stt : this.voice.active;

    $('swTts').setAttribute('aria-checked', String(tts));
    $('swStt').setAttribute('aria-checked', String(stt));

    $('statusTts').classList.toggle('on', tts);
    $('statusStt').classList.toggle('on', stt);
    // 脈動代表「此刻真的在收音」；播報期間會暫停，但燈仍然亮著。
    $('statusStt').classList.toggle('listening', this.voice.listening);

    // 首頁顯示意向，比賽中顯示是否真的握有媒體控制權。
    const mk = $('board').hidden ? this.prefs.mediaKeys : this.mediaKeys.active;
    $('statusMediaKeys').classList.toggle('on', mk);
    $('swMediaKeys').setAttribute('aria-checked', String(this.prefs.mediaKeys));

    // 首頁右上的快速開關
    for (const [id, on] of [
      ['btnTtsQuick', tts],
      ['btnSttQuick', stt],
      ['btnMediaKeysQuick', this.prefs.mediaKeys],
    ] as const) {
      $(id).classList.toggle('on', on);
      $(id).setAttribute('aria-checked', String(on));
    }
  }

  /** 播報聲音的下拉選單：中文語音排前面，其餘歸到「其他語言」。 */
  private renderVoiceOptions(): void {
    const sel = $('selVoice') as HTMLSelectElement;
    const voices = this.announcer.listVoices();

    if (!this.announcer.supported || voices.length === 0) {
      sel.replaceChildren(new Option('這個裝置沒有可用的語音', ''));
      sel.disabled = true;
      return;
    }
    sel.disabled = false;

    const auto = this.announcer.resolvedVoiceName;
    const options: (HTMLOptionElement | HTMLOptGroupElement)[] = [
      new Option(auto ? `自動選擇（${auto}）` : '自動選擇', ''),
    ];

    const groups: [string, SpeechSynthesisVoice[]][] = [
      ['中文語音', voices.filter((v) => v.lang.toLowerCase().startsWith('zh'))],
      ['其他語言', voices.filter((v) => !v.lang.toLowerCase().startsWith('zh'))],
    ];

    for (const [label, list] of groups) {
      if (list.length === 0) continue;
      const group = document.createElement('optgroup');
      group.label = label;
      for (const v of list) group.append(new Option(`${v.name}（${v.lang}）`, v.voiceURI));
      options.push(group);
    }

    sel.replaceChildren(...options);
    sel.value = this.announcer.voiceURI ?? '';
  }

  /** 「為什麼沒有聲音」的說明。Android 沒裝中文語音是最常見的原因。 */
  /** 球權的呈現方式：色暈（預設）或紅色底線（強光模式）。 */
  private applyServeStyle(): void {
    $('board').classList.toggle('serve-bar', this.prefs.serveBar);
    $('swServeBar').setAttribute('aria-checked', String(this.prefs.serveBar));
  }

  private renderVoiceDiag(): void {
    const el = $('voiceDiag');
    const d = this.announcer.diagnose();

    if (!d.supported) {
      el.textContent = '這個瀏覽器不支援語音播報。';
      return;
    }
    if (d.total === 0) {
      el.textContent = '語音引擎沒有回應：這台裝置目前找不到任何可用的語音。';
      return;
    }
    if (d.chinese === 0) {
      el.textContent = `裝置上有 ${d.total} 個語音但沒有中文，請到系統的文字轉語音設定安裝中文語音。`;
      return;
    }
    const lang = d.resolvedLang ? `（${d.resolvedLang}）` : '';
    const off = this.announcer.enabled ? '' : ' · 語音播報目前是關閉的';
    el.textContent = `可用語音 ${d.total} 個，其中中文 ${d.chinese} 個；目前使用 ${d.resolved ?? '系統預設'}${lang}。${off}`;
  }

  /**
   * 指派一顆按鍵給某個角色。
   *
   * 一顆鍵只能對應一個角色，否則同一次按下會同時加分又復原。搶過來時
   * 把原本持有它的角色改成「不指定」，而不是拒絕使用者的選擇。
   */
  private assignMediaKey(role: MediaKeyRole, binding: MediaKeyBinding): void {
    const map = { ...this.prefs.mediaMap };
    if (binding !== 'none') {
      for (const other of ['left', 'right', 'undo'] as MediaKeyRole[]) {
        if (other !== role && map[other] === binding) map[other] = 'none';
      }
    }
    map[role] = binding;
    this.prefs.mediaMap = map;
    store.savePrefs(this.prefs);
    this.mediaKeys.refresh();
    this.renderMediaMap();
  }

  /**
   * 記下實際收到的媒體動作。耳機按了沒反應時，這裡能分辨是「按鍵根本沒送到
   * 頁面」還是「送到了但對應到不指定」—— 兩者的處置完全不同。
   */
  private logMediaEvent(label: string): void {
    this.mediaLog.push({ label, at: Date.now() });
    if (this.mediaLog.length > 10) this.mediaLog.shift();
    if (!$('settings').hidden) this.renderMediaDiag();
  }

  /**
   * 一次按鍵到底發生了什麼：收到哪個動作、距離上一次多久、有沒有真的計分。
   * 間隔是關鍵 —— 按一下收到兩發（間隔很短）跟按兩下才收到一發，
   * 要修的地方完全不同。
   */
  private renderMediaDiag(): void {
    const el = $('mediaDiag');
    if (!this.mediaLog.length) {
      el.textContent = '按一下耳機按鍵，這裡會顯示實際收到的動作與前後發生的事。';
      return;
    }
    const seq = this.mediaLog.map((e, i) => {
      const prev = this.mediaLog[i - 1];
      const gap = prev ? `+${((e.at - prev.at) / 1000).toFixed(1)}s ` : '';
      return `${gap}${e.label}`;
    });
    el.textContent = `時間軸：${seq.join('　')}`;
  }

  private renderSwipeMap(): void {
    $('swSwipe').setAttribute('aria-checked', String(this.prefs.swipe));
    $('swipeFields').hidden = !this.prefs.swipe;

    const byPlayer = this.prefs.swipeFollow === 'player';
    $<HTMLSelectElement>('swipeFollow').value = this.prefs.swipeFollow;

    // 選項名稱跟著模式走，否則「左邊加分」在跟著選手時是錯的說明。
    const [a, b] = this.config.players;
    const label = (action: SwipeAction): string => {
      if (!byPlayer) return SWIPE_ACTION_LABELS[action];
      if (action === 'scoreLeft') return `${a} 加分`;
      if (action === 'scoreRight') return `${b} 加分`;
      return SWIPE_ACTION_LABELS[action];
    };

    for (const [dir, id] of SWIPE_FIELDS) {
      const sel = $<HTMLSelectElement>(id);
      sel.replaceChildren(
        ...(Object.keys(SWIPE_ACTION_LABELS) as SwipeAction[]).map(
          (action) => new Option(label(action), action),
        ),
      );
      sel.value = this.prefs.swipeMap[dir];
      $(`${id}Label`).textContent = SWIPE_DIR_LABELS[dir];
    }
  }

  private renderMediaMap(): void {
    const byPlayer = this.prefs.mediaFollow === 'player';
    $<HTMLSelectElement>('mapFollow').value = this.prefs.mediaFollow;

    // 標籤跟著模式走，否則「左邊加分」在跟著選手時是錯的說明。
    const [a, b] = this.config.players;
    $('mapLeftLabel').textContent = byPlayer ? `${a} 加分` : '左邊加分';
    $('mapRightLabel').textContent = byPlayer ? `${b} 加分` : '右邊加分';

    for (const [role, id] of MAP_FIELDS) {
      const sel = $<HTMLSelectElement>(id);
      sel.replaceChildren(
        ...(Object.keys(MEDIA_BINDING_LABELS) as MediaKeyBinding[])
          // 連按兩下是蓋在加分鍵上的手勢，不是一顆鍵，只有復原能指派。
          .filter((b) => b !== 'doubletap' || role === 'undo')
          .map((b) => new Option(MEDIA_BINDING_LABELS[b], b)),
      );
      sel.value = this.prefs.mediaMap[role];
    }
  }

  private renderVocabFields(): void {
    for (const [key, id] of VOCAB_FIELDS) {
      ($(id) as HTMLInputElement).value = formatPhrases(this.prefs.vocab[key]);
    }
  }

  private previewAnnouncement(): void {
    const names = this.config.players;
    this.announcer.say(`8 比 5，${names[0]} 發球，局點`, { interrupt: true });
  }

  /**
   * 單擊 = 該側加 1 分；雙擊 = 該側減 1 分（僅限本局，不會回溯到上一局）。
   *
   * 第一下會立刻加分以保留即時回饋，因此雙擊時要收回那一分再多扣一分，
   * 淨效果才是使用者預期的「減 1 分」。
   */
  /**
   * 中央局數面板雙擊 = 復原上一步。
   *
   * 放在這裡而不是兩側球場：球場的雙擊已經是「該側扣一分」，語意不同；
   * 而面板不屬於任何一方，拿來做全域的復原剛好。單擊維持沒有作用，
   * 避免記分時手指掃過就誤觸。
   */
  private bindGamesPanel(): void {
    const el = $('gamesCenter');
    let lastTapAt = 0;

    el.addEventListener('pointerup', () => {
      const now = Date.now();
      if (now - lastTapAt <= DOUBLE_TAP_MS) {
        lastTapAt = 0;
        this.undoByGesture();
        return;
      }
      lastTapAt = now;
    });

    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  /**
   * 整個計分板上的滑動手勢：左右滑加分，上滑復原、下滑重做。
   *
   * 掛在 board 的捕獲階段，比兩側球場與局數面板的點擊處理更早拿到事件 ——
   * 認出是滑動就把事件擋下來，那一下才不會又被當成點擊加一次分。
   */
  private bindSwipe(): void {
    const el = $('board');
    let from: { x: number; y: number; at: number; id: number } | null = null;

    el.addEventListener(
      'pointerdown',
      (e) => {
        // 按鈕自己有事情要做；多指觸控一律放棄，避免亂判方向。
        if (!this.prefs.swipe) return;
        if (from || (e.target instanceof HTMLElement && e.target.closest('button'))) {
          from = null;
          return;
        }
        from = { x: e.clientX, y: e.clientY, at: Date.now(), id: e.pointerId };
      },
      true,
    );

    const cancel = () => {
      from = null;
    };
    el.addEventListener('pointercancel', cancel, true);

    el.addEventListener(
      'pointerup',
      (e) => {
        const start = from;
        from = null;
        if (!start || e.pointerId !== start.id) return;

        const verdict = readSwipe(e.clientX - start.x, e.clientY - start.y, Date.now() - start.at);
        if (verdict === 'tap') return; // 位移太小 —— 這是點擊，讓它照常走

        // 走了這麼遠就不是點擊了，把事件擋下來，球場才不會再加一分。
        // 判不出方向也一樣擋，不然斜著滑一段距離卻加了分。
        e.stopPropagation();
        e.preventDefault();
        if (verdict === 'unclear') return;

        this.runSwipe(this.prefs.swipeMap[verdict]);
      },
      true,
    );
  }

  /**
   * 手勢版的復原。設定面板裡的復原鍵按下去看得到畫面變化，這個手勢是隱形的，
   * 因此一定要給回饋 —— 順便留一個一鍵重做的出口。
   */
  private undoByGesture(): void {
    if (this.events.length === 0) {
      this.toast('沒有可以復原的動作');
      return;
    }
    this.undo();
    this.toast('已復原上一步', {
      label: '重做',
      onClick: () => this.redo(),
    });
  }

  private runSwipe(action: SwipeAction): void {
    if (action === 'none') return;
    if (!this.passesGap()) return;
    if (action === 'undo') {
      this.undoByGesture();
      return;
    }
    if (action === 'redo') {
      this.redoByGesture();
      return;
    }
    // 跟著選手：不管這一局站在哪一邊，同一個方向永遠加給同一位。
    // 跟著位置：加畫面上那一半邊的分，換邊之後就換成加給另一位。
    if (this.prefs.swipeFollow === 'player') {
      this.addPointTo(action === 'scoreLeft' ? 0 : 1, 'tap');
    } else {
      this.addPoint(action === 'scoreLeft' ? 'left' : 'right');
    }
  }

  /**
   * 滑動與耳機按鍵的節流：加分、復原、重做一律適用。
   *
   * 真實比賽裡兩次動作之間隔著一整個來回，所以間隔內的第二次觸發幾乎一定是
   * 手滑或按鍵彈跳。bypass 只留給耳機的「連按兩下加分鍵 = 復原」—— 那兩下
   * 本來就要求靠得很近，擋掉整個手勢就沒了；但它仍然會把時間記下去，
   * 緊接著的第三下一樣要等。
   */
  private passesGap(bypass = false): boolean {
    const now = Date.now();
    if (!bypass && now - this.lastInputAt < this.prefs.inputGap) return false;
    this.lastInputAt = now;
    return true;
  }

  /** 手勢版的重做，跟復原一樣要給回饋，並留一個走回頭路的出口。 */
  private redoByGesture(): void {
    if (this.redoStack.length === 0) {
      this.toast('沒有可以重做的動作');
      return;
    }
    this.redo();
    this.toast('已重做', {
      label: '復原',
      onClick: () => this.undo(),
    });
  }

  /**
   * 耳機按鍵計分開關。
   *
   * 與語音計分同樣的分工：首頁只切換偏好，真正取得媒體控制權要等進入比賽 ——
   * enable() 必須在使用者手勢裡呼叫，否則播放會被自動播放政策擋下，
   * 而「開始比賽」那一下正好是手勢。
   */
  private async toggleMediaKeys(): Promise<void> {
    if (!this.mediaKeys.supported) {
      this.toast('這個瀏覽器不支援媒體鍵');
      return;
    }

    const turningOn = !this.prefs.mediaKeys;
    this.prefs.mediaKeys = turningOn;
    store.savePrefs(this.prefs);

    if (!$('board').hidden) {
      // 比賽中：這一下點擊本身就是手勢，可以直接接管。
      if (turningOn) await this.mediaKeys.enable();
      else this.mediaKeys.disable();
    }
    this.renderVoiceState();
  }

  private bindCourt(el: HTMLElement, side: Side): void {
    let lastTapAt = 0;
    // 雙擊第一下之前的事件串：取消扣分時要還原到「整個雙擊手勢之前」。
    let beforeGesture: MatchEvent[] = [];

    const isButton = (t: EventTarget | null) => t instanceof HTMLElement && t.closest('button');

    // 按下與放開都在球場上才算點擊。滑鼠從暫停鍵拖出來放開時，pointerup 會落在
    // 球場上，只看放開的位置就會多加一分。
    let pressed: number | null = null;
    el.addEventListener('pointerdown', (e) => {
      pressed = isButton(e.target) ? null : e.pointerId;
    });

    el.addEventListener('pointerup', (e) => {
      if (isButton(e.target) || pressed !== e.pointerId) return;
      pressed = null;

      const now = Date.now();
      if (now - lastTapAt <= DOUBLE_TAP_MS) {
        lastTapAt = 0;
        this.removePoint(side, 2, beforeGesture);
        return;
      }
      lastTapAt = now;
      beforeGesture = [...this.events];
      this.addPoint(side);
    });

    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // ── 事件寫入 ────────────────────────────────────────────

  private commit(event: MatchEvent): void {
    if (this.state.matchOver) return;
    this.events.push(event);
    this.redoStack = [];
    this.apply();
  }

  private apply(): void {
    const prev = this.state;
    this.state = reduce(this.config, this.events);
    this.rally = 0;

    if (this.state.gameIndex !== prev.gameIndex) this.resetGameClock();

    this.persist();
    this.render();
    this.announceTransition(prev, this.state);
  }

  private persist(): void {
    store.save(this.config, this.events);
  }

  private addPoint(side: Side): void {
    const player = side === 'left' ? this.state.leftPlayer : other(this.state.leftPlayer);
    this.addPointTo(player, 'tap');
  }

  private addPointTo(player: PlayerIndex, source: PointSource): void {
    if (this.state.matchOver) return;
    this.commit({ type: 'POINT', player, source });
  }

  /**
   * 移除本局中該選手最後 count 次得分，用於修正誤觸。
   * 雙擊會傳 2：一分是雙擊自己第一下加上去的，另一分才是真正要扣的。
   */
  private removePoint(side: Side, count = 1, restoreTo?: readonly MatchEvent[]): void {
    const player = side === 'left' ? this.state.leftPlayer : other(this.state.leftPlayer);
    const start = this.indexOfCurrentGameStart();
    const snapshot = [...(restoreTo ?? this.events)];
    let removed = 0;

    for (let i = this.events.length - 1; i >= start && removed < count; i--) {
      const ev = this.events[i];
      if (ev && ev.type === 'POINT' && ev.player === player) {
        this.events.splice(i, 1);
        removed++;
      }
    }

    if (removed === 0) {
      this.toast('本局沒有可扣除的分數');
      return;
    }

    this.redoStack = [];
    this.announcer.cancel();
    this.apply();

    // 快速連續得分有機會被誤判成雙擊，所以留一個一鍵還原的出口。
    this.toast(`${this.config.players[player]} −${count === 2 ? 1 : removed} 分`, {
      label: '取消扣分',
      onClick: () => {
        this.events = snapshot;
        this.redoStack = [];
        this.apply();
      },
    });
  }

  /** 找出目前這一局的第一個事件位置，讓扣分不會影響到已完成的局。 */
  private indexOfCurrentGameStart(): number {
    let completed = 0;
    let points: [number, number] = [0, 0];
    for (let i = 0; i < this.events.length; i++) {
      const ev = this.events[i];
      if (ev?.type !== 'POINT') continue;
      points[ev.player]++;
      if (isGameOver(points)) {
        completed = i + 1;
        points = [0, 0];
      }
    }
    return completed;
  }

  private undo(): void {
    const ev = this.events.pop();
    if (!ev) return;
    this.redoStack.push(ev);
    this.announcer.cancel();
    this.apply();
  }

  private redo(): void {
    const ev = this.redoStack.pop();
    if (!ev) return;
    this.events.push(ev);
    this.apply();
  }

  // ── 暫停（3.4.4.2） ─────────────────────────────────────

  private requestTimeout(side: Side): void {
    const player = side === 'left' ? this.state.leftPlayer : other(this.state.leftPlayer);
    if (!canRequestTimeout(this.state, player)) return;

    this.commit({ type: 'TIMEOUT', player });
    this.pauseGameClock();
    this.announcer.say(`${this.config.players[player]} 請求暫停`);

    this.showCountdown('暫停', `${this.config.players[player]} 的 1 分鐘暫停`, TIMEOUT_MS, () => {
      this.resumeGameClock();
      this.announcer.say('暫停結束');
    });
  }

  // ── 輪換發球法（2.15） ──────────────────────────────────

  private openExpediteDialog(auto: boolean): void {
    if (!expediteAllowed(this.state)) {
      this.toast(
        this.state.expedite ? '輪換發球法已在進行中' : '本局合計已達 18 分，依 2.15.2 不得啟動',
      );
      return;
    }

    const title = auto ? '本局已進行滿 10 分鐘' : '啟動輪換發球法';
    const body = auto
      ? '依 2.15.1，本局已達 10 分鐘且合計未滿 18 分。啟動後每人輪發 1 分，接發方回擊滿 13 板即得分，並延續到本場結束。請選擇時間到的當下球是否仍在比賽中（2.15.3）。'
      : '雙方同意即可隨時啟動。啟動後每人輪發 1 分，接發方回擊滿 13 板即得分，並延續到本場結束。請選擇當下球是否仍在比賽中（2.15.3）。';

    this.showModal(title, body, [
      {
        label: '球仍在比賽中 — 原發球者續發',
        accent: true,
        onClick: () => this.startExpedite(true),
      },
      {
        label: '球不在比賽中 — 改由上一分接球者發球',
        onClick: () => this.startExpedite(false),
      },
      { label: '暫不啟動', dismiss: true, onClick: () => this.closeModal() },
    ]);
  }

  private startExpedite(ballInPlay: boolean): void {
    this.closeModal();
    this.commit({ type: 'EXPEDITE_ON', ballInPlay });
    this.banner('輪換發球法啟動');
    this.announcer.say(
      `啟動輪換發球法，${this.config.players[this.state.server]} 發球`,
      { interrupt: true },
    );
  }

  private bumpRally(): void {
    if (!this.state.expedite || this.state.matchOver) return;
    this.rally++;
    if (this.rally >= EXPEDITE_RETURN_LIMIT) {
      const receiver = this.state.receiver;
      this.rally = 0;
      this.banner('接發方回擊滿 13 板 — 接發方得分');
      this.addPointTo(receiver, 'tap');
      return;
    }
    this.render();
  }

  // ── 語音指令 ────────────────────────────────────────────

  private onVoiceCommand(cmd: VoiceCommand, transcript: string): void {
    if (this.state.matchOver) return;

    switch (cmd.kind) {
      case 'undo':
        this.undo();
        this.toast(`語音：撤銷（聽到「${transcript}」）`);
        return;
      case 'timeout':
        this.requestTimeout(cmd.side);
        return;
      case 'point': {
        const player = cmd.side === 'left' ? this.state.leftPlayer : other(this.state.leftPlayer);
        this.voicePoint(player, transcript);
        return;
      }
      case 'pointByPlayer':
        this.voicePoint(cmd.player, transcript);
        return;
    }
  }

  private voicePoint(player: PlayerIndex, transcript: string): void {
    this.addPointTo(player, 'voice');
    this.toast(`語音計分：${this.config.players[player]} +1（聽到「${transcript}」）`, {
      label: '撤銷',
      onClick: () => this.undo(),
    });
  }

  // ── 畫面更新 ────────────────────────────────────────────

  private render(): void {
    const s = this.state;
    const left = s.leftPlayer;
    const right = other(left);

    // 賽制不再寫成文字，改由中央面板的圓點總數表達。
    $('gameLabel').textContent = `第 ${s.gameIndex + 1} 局`;

    // 「每 2 分換發」是常態，不值得常駐佔版面；只有 deuce 與輪換發球法
    // 這兩個例外狀態才亮出徽章。徽章不寫原因：10:10 比分本身就看得到，
    // 輪換發球法則有底部常駐的 13 板計數列，寫上去只會把面板撐寬到壓住選手名。
    $('modeChip').hidden = !(s.expedite || s.isDeuce);

    // 局數集中在中央面板，顏色跟著左右兩側目前是哪位選手走。
    const gc = $('gamesCenter');
    gc.style.setProperty('--gc-left', left === 0 ? 'var(--p1)' : 'var(--p2)');
    gc.style.setProperty('--gc-right', right === 0 ? 'var(--p1)' : 'var(--p2)');
    $('gamesNumL').textContent = String(s.gamesWon[left]);
    $('gamesNumR').textContent = String(s.gamesWon[right]);
    renderPips($('pipsL'), s.gamesWon[left], s.gamesNeeded);
    renderPips($('pipsR'), s.gamesWon[right], s.gamesNeeded);

    this.paintCourt('L', left);
    this.paintCourt('R', right);

    $('rallyPanel').hidden = !s.expedite;
    $('rallyCount').textContent = String(this.rally);

    if (!$('settings').hidden) this.renderSettings();
  }

  private paintCourt(suffix: 'L' | 'R', player: PlayerIndex): void {
    const s = this.state;
    const court = $(`court${suffix}`);
    court.style.setProperty('--player', player === 0 ? 'var(--p1)' : 'var(--p2)');
    court.style.setProperty('--player-wash', player === 0 ? 'var(--p1-wash)' : 'var(--p2-wash)');

    const score = $(`score${suffix}`);
    if (score.textContent !== String(s.points[player])) {
      court.classList.add('bumped');
      window.setTimeout(() => court.classList.remove('bumped'), 130);
    }
    score.textContent = String(s.points[player]);

    // 球權指示：發球方的分數區加上外框與呼吸燈。
    court.classList.toggle('serving', !s.matchOver && s.server === player);
    court.classList.toggle('game-point', s.gamePointFor === player && s.matchPointFor !== player);
    court.classList.toggle('match-point', s.matchPointFor === player);

    const btn = $(`btnTo${suffix}`) as HTMLButtonElement;
    btn.disabled = !canRequestTimeout(s, player);
    btn.textContent = s.timeoutsUsed[player] ? '暫停已用' : '暫停';
  }

  // ── 播報 ────────────────────────────────────────────────

  private announceTransition(prev: MatchState, next: MatchState): void {
    if (next.matchOver && !prev.matchOver) {
      const w = next.winner as PlayerIndex;
      const text = `${this.config.players[w]} 獲勝，局數 ${next.gamesWon[w]} 比 ${next.gamesWon[other(w)]}`;
      this.banner(text, 8000);
      this.announcer.say(text, { interrupt: true });
      this.showMatchOver(text);
      this.wake.release();
      return;
    }

    if (next.completedGames.length > prev.completedGames.length) {
      const g = next.completedGames[next.completedGames.length - 1];
      if (!g) return;
      const w = g.winner;
      const parts = [
        `${this.config.players[w]} 以 ${g.points[w]} 比 ${g.points[other(w)]} 拿下第 ${next.completedGames.length} 局`,
        `局數 ${next.gamesWon[0]} 比 ${next.gamesWon[1]}`,
        '交換方位',
        `第 ${next.gameIndex + 1} 局，${this.config.players[next.server]} 發球`,
      ];
      this.banner('交換方位 · 局間休息 1 分鐘', GAME_BREAK_MS);
      this.announcer.say(parts.join('，'), { interrupt: true });
      return;
    }

    const total = next.points[0] + next.points[1];
    if (total === 0 || total === prev.points[0] + prev.points[1]) return;

    // 裁判報分習慣：先報發球方的分數。
    const parts = [`${next.points[next.server]} 比 ${next.points[next.receiver]}`];
    if (next.server !== prev.server) parts.push(`${this.config.players[next.server]} 發球`);
    if (next.matchPointFor !== null) parts.push('賽末點');
    else if (next.gamePointFor !== null) parts.push('局點');

    if (next.endsSwitchedInDecider && !prev.endsSwitchedInDecider) {
      parts.push('交換方位');
      this.banner('決勝局 5 分 — 交換方位', 6000);
    } else if (next.towelBreakDue) {
      this.banner('擦汗間歇', 4000);
    }

    this.announcer.say(parts.join('，'), { interrupt: true });
  }

  // ── 計時 ────────────────────────────────────────────────

  private resetGameClock(): void {
    this.elapsedBase = 0;
    this.runningSince = Date.now();
    this.expeditePromptedForGame = -1;
  }

  private pauseGameClock(): void {
    if (this.runningSince === null) return;
    this.elapsedBase += Date.now() - this.runningSince;
    this.runningSince = null;
  }

  private resumeGameClock(): void {
    if (this.runningSince === null) this.runningSince = Date.now();
  }

  private gameElapsed(): number {
    return this.elapsedBase + (this.runningSince === null ? 0 : Date.now() - this.runningSince);
  }

  private tick(): void {
    if ($('board').hidden) return;
    const ms = this.gameElapsed();
    $('timerLabel').textContent = formatClock(ms);

    if (
      this.expeditePromptedForGame !== this.state.gameIndex &&
      expediteDue(this.state, ms) &&
      $('modal').hidden
    ) {
      this.expeditePromptedForGame = this.state.gameIndex;
      this.openExpediteDialog(true);
    }
  }

  // ── 橫幅、提示、對話框 ──────────────────────────────────

  private banner(text: string, ms = 5000): void {
    const el = $('banner');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(this.bannerTimer);
    this.bannerTimer = window.setTimeout(() => {
      el.hidden = true;
    }, ms);
  }

  private toast(text: string, action?: { label: string; onClick: () => void }): void {
    const el = $('toast');
    el.replaceChildren(document.createTextNode(text));
    if (action) {
      const btn = document.createElement('button');
      btn.textContent = action.label;
      btn.addEventListener('click', () => {
        el.hidden = true;
        action.onClick();
      });
      el.append(btn);
    }
    el.hidden = false;
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      el.hidden = true;
    }, action ? 5000 : 3000);
  }

  private showModal(title: string, body: string, actions: ModalAction[]): void {
    $('modalTitle').textContent = title;
    $('modalBody').textContent = body;
    const box = $('modalActions');
    box.replaceChildren(
      ...actions.map((a) => {
        const btn = document.createElement('button');
        btn.textContent = a.label;
        if (a.accent) btn.className = 'accent';
        if (a.danger) btn.className = 'danger';
        if (a.dismiss) btn.dataset.dismiss = '';
        btn.addEventListener('click', a.onClick);
        return btn;
      }),
    );
    $('modal').hidden = false;
  }

  private closeModal(): void {
    $('modal').hidden = true;
    clearInterval(this.countdownHandle);
    this.countdownHandle = 0;
  }

  private showCountdown(title: string, body: string, ms: number, onDone: () => void): void {
    const endAt = Date.now() + ms;
    const finish = () => {
      this.closeModal();
      onDone();
    };

    const render = () => {
      const left = Math.max(0, endAt - Date.now());
      $('modalTitle').textContent = `${title} — ${Math.ceil(left / 1000)} 秒`;
      if (left <= 0) finish();
    };

    this.showModal(title, body, [{ label: '提前結束', accent: true, onClick: finish }]);
    render();
    this.countdownHandle = window.setInterval(render, 250);
  }

  private showMatchOver(text: string): void {
    this.showModal('比賽結束', text, [
      {
        label: '新比賽',
        accent: true,
        onClick: () => {
          this.closeModal();
          this.newMatch();
        },
      },
      { label: '留在記分板', dismiss: true, onClick: () => this.closeModal() },
    ]);
  }

  private confirmNewMatch(): void {
    this.showModal('結束目前比賽？', '這場比賽的所有記錄會被清除，且無法復原。', [
      {
        label: '結束並清除',
        danger: true,
        onClick: () => {
          this.closeModal();
          this.newMatch();
        },
      },
      { label: '取消', accent: true, dismiss: true, onClick: () => this.closeModal() },
    ]);
  }

  private newMatch(): void {
    this.announcer.cancel();
    this.voice.stop();
    // 回到首頁就交還媒體控制權，不要一直霸佔使用者的耳機按鍵。
    this.mediaKeys.disable();
    // store.clear() 只清賽事記錄，prefs 另存一把 key，設定不會被洗掉。
    this.wake.release();
    store.clear();
    this.events = [];
    this.redoStack = [];
    this.state = reduce(this.config, []);
    // 提示裡的「重做」「取消扣分」屬於剛結束的那一場，不能留到首頁。
    $('toast').hidden = true;
    $('board').hidden = true;
    $('setup').hidden = false;
    $('btnResume').hidden = true;
    $('setupHint').textContent = '';

    // 一定要在切回首頁之後重繪。voice.stop() 的通知發生在切換之前，
    // 那時 renderVoiceState 還以為在比賽中、顯示的是「此刻有沒有在收音」，
    // 於是首頁的 🎤 會停在熄滅狀態 —— 而按下去等於把偏好真的關掉。
    this.renderVoiceState();

    // 比賽中擱下的更新，回到首頁就是最好的套用時機。
    if (this.updater.ready) this.updater.apply();
  }
}

// ── 小工具 ────────────────────────────────────────────────

function bindSegmented(id: string): void {
  const group = $(id);
  group.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('button');
    if (!btn || !group.contains(btn)) return;
    for (const b of group.querySelectorAll('button')) b.classList.remove('on');
    btn.classList.add('on');
  });
}

/**
 * 盡力鎖定橫向。
 *
 * lock() 在多數瀏覽器要求先進入全螢幕，iOS Safari 則完全不支援，
 * 因此失敗是常態 —— 回傳成功與否讓呼叫端決定要不要提示使用者。
 */
/**
 * 進入全螢幕並鎖定橫向。
 *
 * 只在觸控裝置自動全螢幕 —— 桌機用一般視窗看板面是正常用法，不該因為按下
 * 「開始比賽」就被搶進全螢幕。被擋下不影響計分，設定裡仍有手動入口。
 */
async function enterFullscreenAndLock(fullscreen: boolean): Promise<void> {
  const touch = window.matchMedia('(pointer: coarse)').matches;
  try {
    if (fullscreen && touch && !document.fullscreenElement && !launchedFullscreen()) {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    }
  } catch {
    /* 使用者手勢過期或瀏覽器政策擋下都屬正常，靜默略過。 */
  }
  await lockLandscape();
}

/**
 * 從主畫面圖示啟動時，視窗本來就是全螢幕（manifest 的 display: fullscreen）。
 *
 * 這時再呼叫 Fullscreen API 什麼都不會多做，只會多跳一次瀏覽器的
 * 「向下滑動即可退出全螢幕」。那個提示網頁關不掉 —— 它刻意設計成關不掉，
 * 防止網站用假的全螢幕冒充系統畫面 —— 唯一的辦法是不去觸發它。
 *
 * 只認 fullscreen、不認 standalone：standalone 還看得到系統狀態列，
 * 呼叫 Fullscreen API 才藏得掉，那一下是有實際作用的。
 */
function launchedFullscreen(): boolean {
  return window.matchMedia('(display-mode: fullscreen)').matches;
}

/** 0 要講成「不限制」，不然滑桿拉到底會顯示「0 ms」，看起來像壞掉。 */
function formatGap(ms: number): string {
  return ms === 0 ? '不限制' : `${ms} ms`;
}

async function lockLandscape(): Promise<boolean> {
  const orientation = screen.orientation as
    | (ScreenOrientation & { lock?: (o: string) => Promise<void> })
    | undefined;
  if (!orientation?.lock) return false;
  try {
    await orientation.lock('landscape');
    return true;
  } catch {
    return false;
  }
}

/** 圓點總數＝取勝所需局數，實心＝已贏局數。 */
function renderPips(host: HTMLElement, won: number, needed: number): void {
  host.replaceChildren(
    ...Array.from({ length: needed }, (_, i) => {
      const dot = document.createElement('span');
      dot.className = i < won ? 'pip won' : 'pip';
      return dot;
    }),
  );
}

function setSegValue(id: string, value: string): void {
  for (const b of $(id).querySelectorAll('button')) {
    b.classList.toggle('on', b.getAttribute('data-value') === value);
  }
}

function segValue(id: string): string {
  return $(id).querySelector('button.on')?.getAttribute('data-value') ?? '0';
}

/** 時間戳記轉 HH:MM，用在「上次檢查更新」。 */
function formatClock2(at: number): string {
  return new Date(at).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
}

function formatClock(ms: number): string {
  const total = Math.floor(ms / 1000);
  const mm = String(Math.floor(total / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}
