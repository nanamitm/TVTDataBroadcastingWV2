// 4Kデータ放送 (ARIB STD-B62) のアプリケーションを表示するiframe
// アプリケーションのファイルはネイティブ側が https://tvtdatabroadcastingwv2-b62.invalid/ から返す。
// このページとは別オリジンなので、アプリケーションからこのページには触れない。

const appOrigin = "https://tvtdatabroadcastingwv2-b62.invalid";
// アプリケーションの文書の解像度。viewportで1920x1080や7680x4320も指定できる (ARIB TR-B39 10.8.1.2)
const defaultAppSize = { width: 3840, height: 2160 };

// web-bmlのAribKeyCodeからアプリケーションに渡すkeyCodeへ (B62Shim.hのVK_*と合わせる)
const keyCodeMap = new Map<number, number>([
    [1, 38], // Up
    [2, 40], // Down
    [3, 37], // Left
    [4, 39], // Right
    [5, 48], [6, 49], [7, 50], [8, 51], [9, 52], [10, 53], [11, 54], [12, 55], [13, 56], [14, 57], // 0-9
    [18, 13], // Enter
    [19, 461], // Back
    [20, 0x1F5], // dボタン
    [21, 406], // 青
    [22, 403], // 赤
    [23, 404], // 緑
    [24, 405], // 黄
]);

type FrameMessage = {
    source: "b62Application",
    type: "destroy" | "show" | "hide",
} | {
    source: "b62Application",
    type: "getEventInformation",
    id: number,
} | {
    source: "b62Application",
    type: "videoRect",
    rect: VideoRect | null,
    // 映像より手前に重なっている要素 (映像の範囲内に切り詰めたもの)
    above?: VideoRect[],
    // 文書の解像度
    viewport?: { width: number, height: number },
} | {
    source: "b62Application",
    type: "hello",
} | {
    source: "b62Application",
    type: "keySet",
    value: number,
} | {
    source: "b62Application",
    type: "romsound",
    id: number,
};

// ネイティブから届く字幕 (TVTDataBroadcastingWV2.cppのSendB62Captions)
export type B62Caption = {
    componentTag: number,
    dataType: number,
    tmd: number,
    // 文書の時刻0を提示するPTS (90kHz)。nullならすぐに渡す
    pts: number | null,
    // 字幕プラグインの表示遅延 (ミリ秒)
    delay: number,
    // ARIB TR-B39 8.10.1.1でCaptionListenerに渡す項目
    languageCode: string,
    resolution: number,
    referenceStartTimeSeconds: number,
    referenceStartTimeFraction: number,
    subtitleSequenceNumber: number,
    subsampleNumber: number,
    lastSubsampleNumber: number,
    data: string,
};

// ネイティブから届くイベントメッセージ (TVTDataBroadcastingWV2.cppのSendB62Captions)
export type B62EventMessage = {
    emtTag: number,
    messageGroupId: number,
    // 0: すぐ、1/5: UTC、2: NPT、3: 番組開始からの相対時刻 (ARIB STD-B60 表11-4)
    timeMode: number,
    // event_msg_UTC / NPT / relativeTimeのNTP形式 (秒と小数部)
    timeSeconds: number,
    timeFraction: number,
    messageType: number,
    messageId: number,
    privateData: string,
};

// ネイティブから届くUTC-NPT参照記述子 (ARIB STD-B60 11.2.2.1)
export type B62NptReference = {
    emtTag: number,
    utcSeconds: number,
    utcFraction: number,
    nptSeconds: number,
    nptFraction: number,
    leapIndicator: number,
    scale: number,
};

// UTCがutcMillisのときNPTがnpt秒だった。scaleが3なら時刻と同じ速さで進み、1なら止まっている
type NptReference = { utcMillis: number, npt: number, leap: number, scale: number };

const dayMillis = 24 * 60 * 60 * 1000;

// うるう秒の調整の境目。参照時刻のUTCの日の終わり (ARIB STD-B60 11.2.2.1のUTC_NPT_leap_indicator)
function leapBoundaryMillis(reference: NptReference): number {
    return Math.floor(reference.utcMillis / dayMillis) * dayMillis + dayMillis;
}

// NPTからUTC (ARIB TR-B39 図11-4)。止まっているNPTが届かない値ならnull
function nptToUtcMillis(reference: NptReference, npt: number): number | null {
    if (reference.scale !== 3) {
        return npt <= reference.npt ? reference.utcMillis : null;
    }
    let utc = reference.utcMillis + (npt - reference.npt) * 1000;
    const boundary = leapBoundaryMillis(reference);
    if (reference.leap === 1 && utc >= boundary) {
        utc -= 1000;
    } else if (reference.leap === 2 && utc >= boundary - 1000) {
        utc += 1000;
    }
    return utc;
}

// NTPの秒は1900年起点。最上位ビットが0なら2036年からの周回 (ARIB STD-B60 11.2.2.2)
function ntpToUnixMillis(seconds: number, fraction: number): number {
    const era = seconds < 0x80000000 ? 2 ** 32 : 0;
    return (seconds + era - 2208988800) * 1000 + fraction / 2 ** 32 * 1000;
}

// これより先のイベントメッセージは時刻がおかしいとみなしてすぐに発火する
const maxEventLeadMillis = 24 * 60 * 60 * 1000;

// PTSとPCRは33ビットで一周する (ミリ秒)
const clockPeriodMillis = 2 ** 33 / 90;
// これより先の字幕は時刻がおかしいとみなしてすぐに渡す
const maxCaptionLeadMillis = 60 * 1000;
// 発火を待たせる字幕・イベントメッセージの上限。NPTの参照が届かない間や、最大24時間先の
// メッセージが続いても際限なく溜めない (古いものから捨てる)
export const maxQueuedMessages = 256;

function pushBounded<T>(queue: T[], item: T) {
    if (queue.length >= maxQueuedMessages) {
        queue.splice(0, queue.length - maxQueuedMessages + 1);
    }
    queue.push(item);
}

function wrapMillis(diff: number): number {
    diff %= clockPeriodMillis;
    if (diff > clockPeriodMillis / 2) {
        diff -= clockPeriodMillis;
    } else if (diff <= -clockPeriodMillis / 2) {
        diff += clockPeriodMillis;
    }
    return diff;
}

// TTMLの時刻 ("00:00:01.500"、"1.5s"、"1500ms" など) をミリ秒に
function parseTtmlTime(value: string): number | null {
    const clock = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(value);
    if (clock) {
        return (Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3])) * 1000;
    }
    const offset = /^(\d+(?:\.\d+)?)(h|m|s|ms)$/.exec(value);
    if (offset) {
        const unit = { h: 3600000, m: 60000, s: 1000, ms: 1 }[offset[2] as "h" | "m" | "s" | "ms"];
        return Number(offset[1]) * unit;
    }
    return null;
}

// TTML文書で最初に表示される時刻 (ミリ秒)
function firstBeginMillis(ttml: string): number {
    let first: number | null = null;
    try {
        const doc = new DOMParser().parseFromString(ttml, "application/xml");
        for (const element of Array.from(doc.querySelectorAll("[begin]"))) {
            const begin = parseTtmlTime(element.getAttribute("begin") ?? "");
            if (begin != null && (first == null || begin < first)) {
                first = begin;
            }
        }
    } catch (e) {
    }
    return first ?? 0;
}

// 重なり合う矩形を、同じ範囲を覆う重ならない矩形に分ける (座標圧縮して行ごとにまとめる)
function disjointRects(rects: VideoRect[]): { left: number, top: number, right: number, bottom: number }[] {
    const boxes = rects.map(r => ({ left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height }))
        .filter(b => b.right > b.left && b.bottom > b.top);
    if (boxes.length === 0) {
        return [];
    }
    const xs = [...new Set(boxes.flatMap(b => [b.left, b.right]))].sort((a, b) => a - b);
    const ys = [...new Set(boxes.flatMap(b => [b.top, b.bottom]))].sort((a, b) => a - b);
    const result: { left: number, top: number, right: number, bottom: number }[] = [];
    for (let j = 0; j + 1 < ys.length; j++) {
        let start: number | null = null;
        for (let i = 0; i < xs.length; i++) {
            const covered = i + 1 < xs.length && boxes.some(b => b.left <= xs[i] && xs[i + 1] <= b.right && b.top <= ys[j] && ys[j + 1] <= b.bottom);
            if (covered && start == null) {
                start = xs[i];
            } else if (!covered && start != null) {
                result.push({ left: start, top: ys[j], right: xs[i], bottom: ys[j + 1] });
                start = null;
            }
        }
    }
    return result;
}

function toBinary4(value: number): string {
    return (value & 0xf).toString(2).padStart(4, "0");
}

// アプリケーションの文書 (3840x2160) 上の映像オブジェクトの位置
type VideoRect = { left: number, top: number, width: number, height: number };

// アプリケーションから届く矩形は信用できない。disjointRects()は件数の3乗に比例するので
// 件数を抑え、有限の数値だけ使う (B62Shim.hは映像に重なる要素を数個しか送らない)
export const maxVideoOverlays = 64;
// 文書の解像度の上限 (ARIB TR-B39 10.8.1.2の最大は7680x4320)
const maxAppDimension = 7680 * 2;

function toVideoRect(value: unknown): VideoRect | null {
    if (value == null || typeof value !== "object") {
        return null;
    }
    const { left, top, width, height } = value as Record<string, unknown>;
    const values = [left, top, width, height];
    if (!values.every(v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= maxAppDimension) ||
        (width as number) < 0 || (height as number) < 0) {
        return null;
    }
    return { left: left as number, top: top as number, width: width as number, height: height as number };
}

export function sanitizeVideoOverlays(value: unknown): VideoRect[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const rects: VideoRect[] = [];
    for (const item of value.slice(0, maxVideoOverlays)) {
        const rect = toVideoRect(item);
        if (rect != null) {
            rects.push(rect);
        }
    }
    return rects;
}

// web-bmlのprogramInfoのうち使うもの
export type B62ProgramInfo = {
    serviceId: number | null,
    originalNetworkId: number | null,
    transportStreamId: number | null,
    eventId: number | null,
    eventName: string | null,
    startTimeUnixMillis: number | null,
    durationSeconds: number | null,
};

// TVTestから得た次の番組の情報
export type B62FollowingEvent = {
    serviceId: number | null,
    eventId: number | null,
    startTimeUnixMillis: number | null,
};

// 視聴者居住地域情報 (ARIB TR-B39 10.1.5)。未設定は空文字列
export type B62Residence = {
    _prefecture: string,
    _regioncode: string,
    _zipcode: string,
};

export class B62ApplicationFrame {
    private readonly container: HTMLElement;
    private frame: HTMLIFrameElement | null = null;
    private currentKey: string | null = null;
    // destroyApplication()で終了したアプリケーション。AITが変わるまで起動し直さない
    private destroyedKey: string | null = null;
    private programInfo: B62ProgramInfo | null = null;
    private videoRect: VideoRect | null = null;
    // 表示中の文書の解像度 (videoRectなどの座標はこの上のもの)
    private appSize = defaultAppSize;
    private videoOverlays: VideoRect[] = [];
    private captionComponents: number[] = [];
    private currentTimeMillis: number | null = null;
    private captionQueue: { due: number, caption: B62Caption }[] = [];
    // 放送の時刻 (TOT) と、それを受け取ったときのPCR
    private broadcastTime: { unixMillis: number, pcrMillis: number | null } | null = null;
    // nptはNPTで時刻を指定したもの (NPTの参照が変わったら発火時刻を計算し直す)
    private eventQueue: { due: number, message: B62EventMessage, npt?: number }[] = [];
    // EMT_tagごとの最新のUTC-NPT参照と、最後に届いたもののEMT_tag
    private nptReferences = new Map<number, NptReference>();
    private latestNptTag: number | null = null;
    // NPTの参照がまだ無いため待っているイベントメッセージ
    private nptPending: B62EventMessage[] = [];
    private readonly onVideoChanged: () => void;
    private readonly playRomSound: (id: number) => void;
    private readonly requestFollowingEvent: () => void;
    private readonly getResidence: () => B62Residence;
    private readonly onKeySetChanged: (keySet: number | null) => void;
    // 表示中の文書のkeySet (OIPFのビット)。アプリケーションが無ければnull
    private keySet: number | null = null;
    // 受信済みのファイルとその版 (キャッシュイベント用)
    private files: [string, string][] = [];
    // 次の番組の情報を待っているgetCurrentEventInformation
    private eventInformationRequests: { source: Window, id: number }[] = [];
    private eventInformationTimeout: number | null = null;
    // requestFollowingEventの答えを待っている。答えが届くかタイムアウトするまで重ねて問い合わせない
    private followingEventRequested = false;

    // onVideoChangedは映像を出す位置が変わったときに呼ばれる。
    // playRomSoundは受信機内蔵音 (romsound://) を鳴らす。
    // requestFollowingEventは次の番組の情報を求め、setFollowingEvent()で答えてもらう
    // getResidenceは受信機に設定された視聴者の居住地域を返す。
    // onKeySetChangedはアプリケーションが受け取るキーの集合 (keySet) が変わったときに呼ばれる (終了したらnull)
    constructor(container: HTMLElement, onVideoChanged: () => void, playRomSound: (id: number) => void, requestFollowingEvent: () => void, getResidence: () => B62Residence,
        onKeySetChanged: (keySet: number | null) => void) {
        this.container = container;
        this.onVideoChanged = onVideoChanged;
        this.playRomSound = playRomSound;
        this.requestFollowingEvent = requestFollowingEvent;
        this.getResidence = getResidence;
        this.onKeySetChanged = onKeySetChanged;
        window.addEventListener("message", (ev) => this.onFrameMessage(ev));
    }

    update(url: string | null, version?: number) {
        if (url == null || !url.startsWith(appOrigin + "/")) {
            this.destroyedKey = null;
            // NPTの参照はサービスのもの
            this.nptReferences.clear();
            this.latestNptTag = null;
            this.nptPending = [];
            this.close();
            return;
        }
        const key = `${url}#${version ?? ""}`;
        if (key === this.currentKey || key === this.destroyedKey) {
            return;
        }
        this.destroyedKey = null;
        this.close();
        const frame = document.createElement("iframe");
        frame.src = url;
        frame.setAttribute("allowtransparency", "true");
        frame.style.position = "absolute";
        frame.style.left = "0px";
        frame.style.top = "0px";
        this.appSize = defaultAppSize;
        frame.style.width = `${this.appSize.width}px`;
        frame.style.height = `${this.appSize.height}px`;
        frame.style.border = "none";
        frame.style.background = "transparent";
        frame.style.colorScheme = "normal";
        frame.style.transformOrigin = "0px 0px";
        // データ放送の表示 (BML) より上、字幕やコメントより下に置く
        const content = this.container.querySelector(".data-broadcasting-browser-content");
        this.container.insertBefore(frame, content?.nextSibling ?? null);
        this.frame = frame;
        this.currentKey = key;
        this.resize();
    }

    // アプリケーションが動いていればキーを渡してtrueを返す
    processKey(aribKeyCode: number): boolean {
        const frame = this.frame;
        if (frame?.contentWindow == null) {
            return false;
        }
        const keyCode = keyCodeMap.get(aribKeyCode);
        if (keyCode != null) {
            frame.contentWindow.postMessage({ source: "b62Host", type: "key", keyCode }, appOrigin);
        }
        // 対応するキーがなくてもBMLには渡さない (4KではBMLは動かない)
        return true;
    }

    // サービスの字幕・文字スーパーのcomponent_tag (PMTから)
    setCaptionComponents(tags: number[]) {
        if (tags.length === this.captionComponents.length && tags.every((tag, i) => tag === this.captionComponents[i])) {
            return;
        }
        this.captionComponents = tags;
        this.postCaptionComponents();
    }

    private postCaptionComponents() {
        this.frame?.contentWindow?.postMessage({ source: "b62Host", type: "captionComponents", tags: this.captionComponents }, appOrigin);
    }

    // 字幕を提示時刻まで待たせてからアプリケーションに渡す
    pushCaption(caption: B62Caption) {
        if (this.frame == null) {
            return;
        }
        if (caption.pts == null) {
            this.deliverCaption(caption);
            return;
        }
        // TMDが1111 (時刻制御なし) ならbeginは無視する (ARIB TR-B39 8.5.9.2)
        const begin = caption.dataType === 0 && caption.tmd !== 0b1111 ? firstBeginMillis(caption.data) : 0;
        const due = caption.pts / 90 + begin + caption.delay;
        pushBounded(this.captionQueue, { due, caption });
        this.flushCaptions();
    }

    // 映像の時刻 (PCR、ミリ秒)
    updateTime(pcrMillis: number) {
        this.currentTimeMillis = pcrMillis;
        // TOTが先に届いた場合は最初のPCRを補間の起点にする。
        if (this.broadcastTime != null && this.broadcastTime.pcrMillis == null) {
            this.broadcastTime.pcrMillis = pcrMillis;
        }
        this.flushCaptions();
        this.flushEventMessages();
    }

    // TOTの時刻
    setBroadcastTime(unixMillis: number) {
        const hadTime = this.broadcastTime != null;
        this.broadcastTime = { unixMillis, pcrMillis: this.currentTimeMillis };
        // 放送の時刻が分かるまで待たせていたNPTのイベントメッセージ
        if (!hadTime && this.nptPending.length > 0) {
            const waiting = this.nptPending;
            this.nptPending = [];
            for (const pending of waiting) {
                this.pushEventMessage(pending);
            }
        }
        this.flushEventMessages();
        this.postUtcNpt();
    }

    // UTC-NPT参照記述子が届いた (NPT参照メッセージ、ARIB TR-B39 11.2.4.2)
    setNptReference(message: B62NptReference) {
        const reference: NptReference = {
            utcMillis: ntpToUnixMillis(message.utcSeconds, message.utcFraction),
            npt: message.nptSeconds + message.nptFraction / 2 ** 32,
            leap: message.leapIndicator,
            scale: message.scale,
        };
        this.nptReferences.set(message.emtTag, reference);
        this.latestNptTag = message.emtTag;
        // NPTが付け直されたかもしれないので、NPTで待っているものは計算し直す
        const retimed = this.eventQueue.filter(entry => entry.npt != null);
        this.eventQueue = this.eventQueue.filter(entry => entry.npt == null);
        const waiting = this.nptPending;
        this.nptPending = [];
        for (const entry of retimed) {
            this.queueNptEventMessage(entry.message, entry.npt!);
        }
        for (const pending of waiting) {
            this.pushEventMessage(pending);
        }
        this.flushEventMessages();
        this.postUtcNpt();
    }

    private latestNptReference(): NptReference | null {
        return this.latestNptTag != null ? this.nptReferences.get(this.latestNptTag) ?? null : null;
    }

    private queueNptEventMessage(message: B62EventMessage, npt: number) {
        const reference = this.latestNptReference();
        const due = reference != null ? nptToUtcMillis(reference, npt) : null;
        if (due == null) {
            pushBounded(this.nptPending, message);
            return;
        }
        pushBounded(this.eventQueue, { due, message, npt });
    }

    // アプリケーションのUTC-NPTのAPI (getUTCNPTなど) のために、参照と放送の時刻を渡す
    private postUtcNpt() {
        const now = this.broadcastNow();
        this.frame?.contentWindow?.postMessage({
            source: "b62Host",
            type: "utcnpt",
            references: [...this.nptReferences].map(([tag, reference]) => ({ tag, ...reference })),
            latestTag: this.latestNptTag,
            // 放送の時刻とこのPCの時計の差
            clockOffsetMillis: now != null ? now - Date.now() : 0,
            service: {
                original_network_id: this.programInfo?.originalNetworkId ?? null,
                tlv_stream_id: this.programInfo?.transportStreamId ?? null,
                service_id: this.programInfo?.serviceId ?? null,
            },
        }, appOrigin);
    }

    // 今の放送の時刻 (TOTにその後進んだPCRを足したもの)
    private broadcastNow(): number | null {
        const base = this.broadcastTime;
        if (base == null) {
            return null;
        }
        if (base.pcrMillis == null || this.currentTimeMillis == null) {
            return base.unixMillis;
        }
        return base.unixMillis + wrapMillis(this.currentTimeMillis - base.pcrMillis);
    }

    // イベントメッセージを発火時刻まで待たせてからアプリケーションに渡す
    pushEventMessage(message: B62EventMessage) {
        if (this.frame == null) {
            return;
        }
        let due: number | null = null;
        if (message.timeMode === 1 || message.timeMode === 5) {
            due = ntpToUnixMillis(message.timeSeconds, message.timeFraction);
        } else if (message.timeMode === 3) {
            const start = this.programInfo?.startTimeUnixMillis;
            if (start != null) {
                due = start + (message.timeSeconds + message.timeFraction / 2 ** 32) * 1000;
            }
        } else if (message.timeMode === 2) {
            // NPTの参照が届くまで待つ
            if (this.broadcastNow() == null) {
                pushBounded(this.nptPending, message);
                return;
            }
            this.queueNptEventMessage(message, message.timeSeconds + message.timeFraction / 2 ** 32);
            this.flushEventMessages();
            return;
        } else if (message.timeMode !== 0) {
            console.warn("[TVTDataBroadcastingWV2] unsupported event message time_mode", message.timeMode);
            return;
        }
        if (due == null || this.broadcastNow() == null) {
            this.deliverEventMessage(message);
            return;
        }
        pushBounded(this.eventQueue, { due, message });
        this.flushEventMessages();
    }

    private flushEventMessages() {
        const now = this.broadcastNow();
        if (now == null || this.eventQueue.length === 0) {
            return;
        }
        const ready = this.eventQueue.filter(entry => entry.due <= now || entry.due - now > maxEventLeadMillis);
        if (ready.length === 0) {
            return;
        }
        this.eventQueue = this.eventQueue.filter(entry => !ready.includes(entry));
        ready.sort((a, b) => a.due - b.due);
        for (const entry of ready) {
            this.deliverEventMessage(entry.message);
        }
    }

    // ARIB STD-B62のGeneralEventMessageの形にする。message_idはevent_msg_idの上位8ビット、
    // message_versionは下位8ビット
    private deliverEventMessage(message: B62EventMessage) {
        this.frame?.contentWindow?.postMessage({
            source: "b62Host",
            type: "eventMessage",
            message: {
                source: { event_message_tag: message.emtTag },
                message_group_id: message.messageGroupId,
                message_id: message.messageId >> 8,
                message_version: message.messageId & 0xff,
                private_data_byte: message.privateData,
            },
        }, appOrigin);
    }

    private flushCaptions() {
        const now = this.currentTimeMillis;
        if (now == null || this.captionQueue.length === 0) {
            return;
        }
        const ready = this.captionQueue.filter(entry => {
            const lead = wrapMillis(entry.due - now);
            return lead <= 0 || lead > maxCaptionLeadMillis;
        });
        if (ready.length === 0) {
            return;
        }
        this.captionQueue = this.captionQueue.filter(entry => !ready.includes(entry));
        ready.sort((a, b) => wrapMillis(a.due - b.due));
        for (const entry of ready) {
            this.deliverCaption(entry.caption);
        }
    }

    // ARIB STD-B62のCaptionListenerに渡す形 (ARIB TR-B39 8.10.1.1 図8-23、表8-26)。
    // dataはTTML文書 (0000) とSVGフォント (0110) のときだけ入れ、それ以外は空文字列
    private deliverCaption(caption: B62Caption) {
        const payload = JSON.stringify({
            ISO_639_language_code: caption.languageCode,
            TMD: toBinary4(caption.tmd),
            resolution: toBinary4(caption.resolution),
            reference_start_time_seconds: caption.referenceStartTimeSeconds,
            reference_start_time_fraction: caption.referenceStartTimeFraction,
            subtitle_sequence_number: caption.subtitleSequenceNumber,
            subsample_number: caption.subsampleNumber,
            last_subsample_number: caption.lastSubsampleNumber,
            data_type: toBinary4(caption.dataType),
            data: caption.dataType === 0 || caption.dataType === 6 ? caption.data : "",
        });
        this.frame?.contentWindow?.postMessage({ source: "b62Host", type: "caption", componentTag: caption.componentTag, payload }, appOrigin);
    }

    private takeEventInformationRequests() {
        if (this.eventInformationTimeout != null) {
            window.clearTimeout(this.eventInformationTimeout);
            this.eventInformationTimeout = null;
        }
        const requests = this.eventInformationRequests;
        this.eventInformationRequests = [];
        return requests;
    }

    // getCurrentEventInformationに答える。followingは次の番組 (分からなければnull)
    setFollowingEvent(following: B62FollowingEvent | null) {
        this.followingEventRequested = false;
        const requests = this.takeEventInformationRequests();
        if (requests.length === 0) {
            return;
        }
        // ARIB STD-B62のgetCurrentEventInformationの形にする (分かる項目のみ)。
        // アプリケーションはstart_timeなどをDateとして扱う (postMessageはDateをそのまま渡せる)
        const info = this.programInfo;
        const start = info?.startTimeUnixMillis != null ? new Date(info.startTimeUnixMillis) : null;
        // 別のサービスや、今の番組より前の情報は使わない
        const next = following != null && following.eventId != null && following.startTimeUnixMillis != null &&
            following.serviceId === info?.serviceId && following.eventId !== info?.eventId &&
            (start == null || following.startTimeUnixMillis > start.getTime()) ? following : null;
        const data = {
            service_id: info?.serviceId ?? null,
            original_network_id: info?.originalNetworkId ?? null,
            transport_stream_id: info?.transportStreamId ?? null,
            event_id: info?.eventId ?? null,
            event_name: info?.eventName ?? null,
            start_time: start,
            duration: info?.durationSeconds ?? null,
            f_event_id: next?.eventId ?? null,
            // 次の番組が分からなければ今の番組と同じ開始時刻にして、次の番組は無いものとして扱わせる
            f_start_time: next?.startTimeUnixMillis != null ? new Date(next.startTimeUnixMillis) : start,
        };
        for (const request of requests) {
            try {
                request.source.postMessage({ source: "b62Host", id: request.id, data }, appOrigin);
            } catch {
                // アプリケーションが既に終了している
            }
        }
    }

    // 受信済みのファイルの一覧が変わった
    setFiles(files: [string, string][]) {
        this.files = files;
        this.postFiles();
    }

    private postFiles() {
        this.frame?.contentWindow?.postMessage({ source: "b62Host", type: "cacheFiles", files: this.files }, appOrigin);
    }

    setProgramInfo(programInfo: B62ProgramInfo) {
        this.programInfo = programInfo;
    }

    resize() {
        if (this.frame == null) {
            return;
        }
        const width = this.container.clientWidth || 960;
        const height = this.container.clientHeight || 540;
        this.frame.style.transform = `scale(${width / this.appSize.width}, ${height / this.appSize.height})`;
    }

    // 映像を出す位置 (このページのビューポート座標)。アプリケーションが映像を置いていなければnull
    videoRectInViewport(): DOMRect | null {
        if (this.frame == null || this.videoRect == null || this.frame.style.visibility === "hidden") {
            return null;
        }
        const frameRect = this.frame.getBoundingClientRect();
        const scaleX = frameRect.width / this.appSize.width;
        const scaleY = frameRect.height / this.appSize.height;
        return new DOMRect(
            frameRect.left + this.videoRect.left * scaleX,
            frameRect.top + this.videoRect.top * scaleY,
            this.videoRect.width * scaleX,
            this.videoRect.height * scaleY);
    }

    // 映像オブジェクトの部分をくり抜き、下にある映像ウィンドウを見せる
    private updateVideoHole() {
        if (this.frame == null) {
            return;
        }
        const r = this.videoRect;
        if (r == null) {
            this.frame.style.clipPath = "";
            return;
        }
        const left = Math.max(0, r.left), top = Math.max(0, r.top);
        const right = Math.min(this.appSize.width, r.left + r.width), bottom = Math.min(this.appSize.height, r.top + r.height);
        // evenodd: 全体、映像の穴、穴の中で手前に重なる要素 (重ならないように分割したもの) の順に重ねる。
        // 各矩形は原点から行って戻るので、つなぎの線は面積を持たない
        const rects = [{ left: 0, top: 0, right: this.appSize.width, bottom: this.appSize.height }, { left, top, right, bottom }, ...disjointRects(this.videoOverlays)];
        const points = rects.flatMap(q => [
            `${q.left}px ${q.top}px`, `${q.right}px ${q.top}px`, `${q.right}px ${q.bottom}px`, `${q.left}px ${q.bottom}px`, `${q.left}px ${q.top}px`, "0 0",
        ]);
        this.frame.style.clipPath = `polygon(evenodd, ${points.join(", ")})`;
    }

    private close() {
        this.takeEventInformationRequests();
        this.captionQueue = [];
        this.eventQueue = [];
        // Keep service-level references, but never replay the old application's
        // events into an iframe created after this one has closed.
        this.nptPending = [];
        const hadVideo = this.videoRect != null;
        this.frame?.remove();
        this.frame = null;
        this.currentKey = null;
        this.videoRect = null;
        if (hadVideo) {
            this.onVideoChanged();
        }
        this.setKeySet(null);
    }

    private setKeySet(keySet: number | null) {
        if (keySet !== this.keySet) {
            this.keySet = keySet;
            this.onKeySetChanged(keySet);
        }
    }

    private onFrameMessage(ev: MessageEvent) {
        if (ev.origin !== appOrigin || this.frame == null || ev.source !== this.frame.contentWindow) {
            return;
        }
        const message = ev.data as FrameMessage;
        if (message?.source !== "b62Application") {
            return;
        }
        if (message.type === "getEventInformation") {
            // 次の番組の情報が届いてから答える
            this.eventInformationRequests.push({ source: ev.source as Window, id: message.id });
            if (this.eventInformationTimeout == null) {
                this.eventInformationTimeout = window.setTimeout(() => this.setFollowingEvent(null), 1000);
                // 前の文書のための問い合わせがまだ答えを待っていれば、その答えで新しい要求にも答える
                if (!this.followingEventRequested) {
                    this.followingEventRequested = true;
                    this.requestFollowingEvent();
                }
            }
        } else if (message.type === "romsound") {
            if (Number.isInteger(message.id)) {
                this.playRomSound(message.id);
            }
        } else if (message.type === "keySet") {
            if (Number.isInteger(message.value)) {
                this.setKeySet(message.value >>> 0);
            }
        } else if (message.type === "hello") {
            // 同じiframe内の遷移でも、新しい文書では要求IDが1から始まる。
            this.takeEventInformationRequests();
            // 新しい文書はまだkeySetを設定しておらず、映像も置いていない。前の文書
            // (トップ画面など) の映像の位置とくり抜きを残すと、映像が小さいまま残る
            this.setKeySet(0);
            if (this.videoRect != null || this.videoOverlays.length > 0) {
                this.videoRect = null;
                this.videoOverlays = [];
                this.updateVideoHole();
                this.onVideoChanged();
            }
            this.postFiles();
            this.postUtcNpt();
            this.postCaptionComponents();
            this.frame?.contentWindow?.postMessage({ source: "b62Host", type: "residence", residence: this.getResidence() }, appOrigin);
        } else if (message.type === "videoRect") {
            const viewport = message.viewport;
            if (viewport != null && Number.isFinite(viewport.width) && Number.isFinite(viewport.height) &&
                viewport.width > 0 && viewport.height > 0 &&
                viewport.width <= maxAppDimension && viewport.height <= maxAppDimension &&
                (viewport.width !== this.appSize.width || viewport.height !== this.appSize.height)) {
                this.appSize = { width: viewport.width, height: viewport.height };
                this.frame.style.width = `${this.appSize.width}px`;
                this.frame.style.height = `${this.appSize.height}px`;
                this.resize();
            }
            this.videoRect = toVideoRect(message.rect);
            this.videoOverlays = sanitizeVideoOverlays(message.above);
            this.updateVideoHole();
            this.onVideoChanged();
        } else if (message.type === "destroy") {
            this.destroyedKey = this.currentKey;
            this.close();
        } else if (message.type === "hide") {
            this.frame.style.visibility = "hidden";
            this.onVideoChanged();
        } else if (message.type === "show") {
            this.frame.style.visibility = "visible";
            this.onVideoChanged();
        }
    }
}
