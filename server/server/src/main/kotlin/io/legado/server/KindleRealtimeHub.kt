package io.legado.server

import io.ktor.websocket.CloseReason
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.util.EnumMap
import java.util.EnumSet
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Post-commit mutation signals emitted by [Database] outside its write lock.
 */
enum class KindleChangeSignal {
    PLAN_CHANGED,
    CACHE_PROGRESS,
    CACHE_STATE,
    PUBLICATION_CHANGED,
    DEVICES_CHANGED,
    DEVICE_SEEN_CHANGED,
    CONFLICTS_CHANGED,
}

enum class KindleRealtimeTopic(val wire: String) {
    AUTO("auto"),
    DRAFT("draft"),
    DEVICES("devices"),
    CONFLICTS("conflicts"),
    CACHE("cache");

    companion object {
        val ALL: Set<KindleRealtimeTopic> = EnumSet.allOf(KindleRealtimeTopic::class.java)

        fun parseList(raw: Collection<String>?): Set<KindleRealtimeTopic> {
            if (raw.isNullOrEmpty()) return ALL
            val out = EnumSet.noneOf(KindleRealtimeTopic::class.java)
            for (item in raw) {
                val normalized = item.trim().lowercase()
                entries.firstOrNull { it.wire == normalized }?.let { out.add(it) }
            }
            return if (out.isEmpty()) ALL else out
        }
    }
}

@Serializable
data class KindleRealtimeData(
    val auto: KindleAutoPublishStatus? = null,
    val draft: KindleDraftResponse? = null,
    val devices: List<KindleDeviceSummary>? = null,
    val conflicts: List<KindleProgressConflict>? = null,
    val cache: KindleCacheSnapshot? = null,
)

@Serializable
data class KindleCacheTaskItem(
    val sourceId: String,
    val bookUrl: String,
    val name: String,
    val author: String? = null,
    val bookKind: String? = null,
    val cacheState: String,
    val cachedChapters: Int = 0,
    val totalChapters: Int = 0,
    val catalogChapters: Int = 0,
    val cacheError: String? = null,
)

@Serializable
data class KindleCacheSnapshot(
    val tasks: List<KindleCacheTaskItem> = emptyList(),
    val shelfTaskCount: Int = 0,
)

internal fun buildKindleCacheSnapshot(
    database: Database,
    mangaPrefetch: MangaPrefetchService?,
    audioPrefetch: AudioPrefetchService?,
): KindleCacheSnapshot {
    val shelf = bookshelfWithMediaCache(database, mangaPrefetch, audioPrefetch)
    var shelfTaskCount = 0
    val tasks = ArrayList<KindleCacheTaskItem>()
    for (item in shelf) {
        if (item.cacheState == "pending" || item.cacheState == "caching" ||
            item.cacheState == "failed" || item.cacheState == "paused" || item.updateError
        ) {
            shelfTaskCount++
        }
        if (item.bookKind == BookKind.LOCAL.wire || BookKind.isLocalRef(item.sourceId, item.bookUrl)) continue
        if (item.cacheState != "pending" && item.cacheState != "caching" &&
            item.cacheState != "paused" && item.cacheState != "failed"
        ) {
            continue
        }
        tasks.add(
            KindleCacheTaskItem(
                sourceId = item.sourceId,
                bookUrl = item.bookUrl,
                name = item.name,
                author = item.author,
                bookKind = item.bookKind,
                cacheState = item.cacheState,
                cachedChapters = item.cachedChapters,
                totalChapters = item.totalChapters,
                catalogChapters = item.catalogChapters,
                cacheError = item.cacheError,
            ),
        )
    }
    tasks.sortWith(compareBy({ it.sourceId }, { it.bookUrl }))
    return KindleCacheSnapshot(tasks = tasks, shelfTaskCount = shelfTaskCount)
}

@Serializable
data class KindleRealtimeEnvelope(
    val type: String,
    val epoch: String,
    val revision: Long,
    @SerialName("topic_revisions") val topicRevisions: Map<String, Long> = emptyMap(),
    @SerialName("topic_errors") val topicErrors: Map<String, String> = emptyMap(),
    val data: KindleRealtimeData? = null,
    val message: String? = null,
)

@Serializable
data class KindleRealtimeClientMessage(
    val type: String,
    val csrf: String? = null,
    val topics: List<String>? = null,
)

/**
 * Single-aggregator, partitioned-snapshot real-time hub for Kindle management state.
 *
 * - Shares cached snapshots, per-topic revisions, and per-topic error states across all clients.
 * - Serializes DB refreshes per topic (including scheduler draft evaluations) and guards commits
 *   strictly by monotonic signal sequence so an older query can never overwrite newer cache.
 * - Enforces per-topic backoff (1s..30s) across BOTH aggregator and non-forced snapshots.
 * - Isolates device `lastSeenAt` throttle so neither other topics, mid-query arrivals, nor
 *   ordinary snapshots bypass the 10s window while guaranteeing trailing flush.
 */
class KindleRealtimeHub(
    private val service: KindleSyncService,
    private val autoPublish: KindleAutoPublishScheduler,
    val epoch: String = UUID.randomUUID().toString(),
    private val maxGlobalConnections: Int = 64,
    private val maxSessionConnections: Int = 6,
    private val deviceSeenThrottleMs: Long = 10_000L,
    private val cacheProgressThrottleMs: Long = 1_000L,
    private val nowMillis: () -> Long = System::currentTimeMillis,
    private val log: (String) -> Unit = {},
) {
    class Subscription internal constructor(
        val id: String,
        val sessionId: String,
        initialTopics: Set<KindleRealtimeTopic>,
        internal val onDisconnect: (CloseReason) -> Unit,
    ) {
        internal val lock = Any()
        internal val topics: EnumSet<KindleRealtimeTopic> = EnumSet.copyOf(initialTopics)
        internal val sentRevisions: MutableMap<KindleRealtimeTopic, Long> = mutableMapOf()
        internal val wakeups: Channel<Unit> = Channel(Channel.CONFLATED)
        private val disconnected = AtomicBoolean(false)

        fun isDisconnected(): Boolean = disconnected.get()

        internal fun markDisconnected(reason: CloseReason) {
            if (disconnected.compareAndSet(false, true)) {
                wakeups.close()
                runCatching { onDisconnect(reason) }
            }
        }

        fun updateTopics(
            next: Set<KindleRealtimeTopic>,
            sentNow: Map<KindleRealtimeTopic, Long> = emptyMap(),
        ) {
            synchronized(lock) {
                topics.clear()
                topics.addAll(next)
                for ((topic, rev) in sentNow) {
                    val prev = sentRevisions[topic] ?: 0L
                    if (rev > prev) sentRevisions[topic] = rev
                }
            }
            if (!disconnected.get()) wakeups.trySend(Unit)
        }

        internal fun snapshotTopics(): Set<KindleRealtimeTopic> = synchronized(lock) {
            EnumSet.copyOf(topics)
        }

        internal fun markSent(revisions: Map<KindleRealtimeTopic, Long>) {
            synchronized(lock) {
                for ((topic, rev) in revisions) {
                    val prev = sentRevisions[topic] ?: 0L
                    if (rev > prev) sentRevisions[topic] = rev
                }
            }
        }

        internal fun pendingTopics(currentRevisions: Map<KindleRealtimeTopic, Long>): Set<KindleRealtimeTopic> =
            synchronized(lock) {
                val out = EnumSet.noneOf(KindleRealtimeTopic::class.java)
                for (topic in topics) {
                    val latest = currentRevisions[topic] ?: 0L
                    val sent = sentRevisions[topic] ?: 0L
                    if (latest > sent) out.add(topic)
                }
                out
            }

        internal fun isInterestedIn(topic: KindleRealtimeTopic): Boolean = synchronized(lock) {
            topic in topics
        }
    }

    internal data class SnapshotResult(
        val envelope: KindleRealtimeEnvelope,
        val topicRevisions: Map<KindleRealtimeTopic, Long>,
    )

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val started = AtomicBoolean(false)
    private val stateLock = Any()

    private val topicRefreshLocks: Map<KindleRealtimeTopic, Mutex> = mapOf(
        KindleRealtimeTopic.DRAFT to Mutex(),
        KindleRealtimeTopic.DEVICES to Mutex(),
        KindleRealtimeTopic.CONFLICTS to Mutex(),
        KindleRealtimeTopic.CACHE to Mutex(),
    )
    private val topicSignalSeq: Map<KindleRealtimeTopic, AtomicLong> = EnumMap<KindleRealtimeTopic, AtomicLong>(
        KindleRealtimeTopic::class.java,
    ).apply {
        KindleRealtimeTopic.entries.forEach { put(it, AtomicLong(0L)) }
    }
    private val lastCommittedSeq: MutableMap<KindleRealtimeTopic, Long> = EnumMap<KindleRealtimeTopic, Long>(
        KindleRealtimeTopic::class.java,
    ).apply {
        KindleRealtimeTopic.entries.forEach { put(it, -1L) }
    }
    private val topicFailureCounts: MutableMap<KindleRealtimeTopic, Int> = EnumMap(KindleRealtimeTopic::class.java)
    private val topicRetryNotBeforeMs: MutableMap<KindleRealtimeTopic, Long> = EnumMap(KindleRealtimeTopic::class.java)
    private val topicLastErrors: MutableMap<KindleRealtimeTopic, String> = EnumMap(KindleRealtimeTopic::class.java)

    private var globalRevision = 1L
    private var cachedAuto: KindleAutoPublishStatus = autoPublish.status()
    private var autoRev = 1L
    private var cachedDraft: KindleDraftResponse? = null
    private var draftRev = 0L
    private var cachedDevices: List<KindleDeviceSummary>? = null
    private var devicesRev = 0L
    private var cachedConflicts: List<KindleProgressConflict>? = null
    private var conflictsRev = 0L
    @Volatile
    private var cacheSnapshotProvider: (() -> KindleCacheSnapshot)? = null
    private var cachedCache: KindleCacheSnapshot? = null
    private var cacheRev = 0L
    private var cacheProgressNotBeforeMs = 0L
    private var cacheImmediatePending = false
    private var lastCacheQueryMs = -1L

    private val dirtyTopics: EnumSet<KindleRealtimeTopic> = EnumSet.of(
        KindleRealtimeTopic.DRAFT,
        KindleRealtimeTopic.DEVICES,
        KindleRealtimeTopic.CONFLICTS,
        KindleRealtimeTopic.CACHE,
    )
    private val aggregatorWakeups = Channel<Unit>(Channel.CONFLATED)

    // Isolated throttle state for high-frequency device lastSeenAt writes.
    // Signal seq is ONLY bumped when promoted to dirtyTopics (never while still throttled).
    private var deviceSeenPending = false
    private var lastDeviceSeenPromotedMs = 0L
    private var deviceSeenEligibleAtMs = 0L

    private val subscribers = CopyOnWriteArraySet<Subscription>()
    private val totalConnections = AtomicInteger(0)
    private val sessionConnections = ConcurrentHashMap<String, Int>()

    fun start() {
        if (started.getAndSet(true)) return
        scope.launch {
            autoPublish.statusFlow.collect { nextStatus ->
                var changed = false
                synchronized(stateLock) {
                    if (nextStatus != cachedAuto) {
                        cachedAuto = nextStatus
                        globalRevision++
                        autoRev = globalRevision
                        changed = true
                    }
                }
                if (changed) notifySubscribers(EnumSet.of(KindleRealtimeTopic.AUTO))
            }
        }
        scope.launch { aggregatorLoop() }
    }

    fun stop() {
        started.set(false)
        val reason = CloseReason(CloseReason.Codes.GOING_AWAY, "服务正在关闭")
        for (sub in subscribers.toList()) {
            sub.markDisconnected(reason)
        }
        subscribers.clear()
        totalConnections.set(0)
        sessionConnections.clear()
        scope.cancel()
    }

    fun attachCacheSnapshotProvider(provider: () -> KindleCacheSnapshot) {
        cacheSnapshotProvider = provider
        val wakeAggregator: Boolean
        synchronized(stateLock) {
            topicSignalSeq.getValue(KindleRealtimeTopic.CACHE).incrementAndGet()
            dirtyTopics.add(KindleRealtimeTopic.CACHE)
            cacheProgressNotBeforeMs = 0L
            wakeAggregator = hasSubscriberForAny(setOf(KindleRealtimeTopic.CACHE))
        }
        if (wakeAggregator) aggregatorWakeups.trySend(Unit)
    }

    /**
     * Entry point wired into [Database.setKindleChangeListener].
     * Always called outside [Database] locks; strictly non-blocking.
     */
    fun onDatabaseChanges(signals: Set<KindleChangeSignal>) {
        if (signals.isEmpty()) return
        val planChanged = KindleChangeSignal.PLAN_CHANGED in signals ||
            KindleChangeSignal.PUBLICATION_CHANGED in signals
        val cacheStateChanged = KindleChangeSignal.CACHE_STATE in signals
        val cacheProgressChanged = KindleChangeSignal.CACHE_PROGRESS in signals

        if (planChanged) {
            topicSignalSeq.getValue(KindleRealtimeTopic.DRAFT).incrementAndGet()
            autoPublish.invalidatePlan()
        } else if (cacheStateChanged) {
            autoPublish.wakeForCacheState()
        } else if (cacheProgressChanged) {
            autoPublish.wakeForCacheProgress()
        }

        val immediateDirty = EnumSet.noneOf(KindleRealtimeTopic::class.java)
        if (planChanged) immediateDirty.add(KindleRealtimeTopic.DRAFT)
        if (KindleChangeSignal.DEVICES_CHANGED in signals) {
            topicSignalSeq.getValue(KindleRealtimeTopic.DEVICES).incrementAndGet()
            immediateDirty.add(KindleRealtimeTopic.DEVICES)
        }
        if (KindleChangeSignal.CONFLICTS_CHANGED in signals) {
            topicSignalSeq.getValue(KindleRealtimeTopic.CONFLICTS).incrementAndGet()
            immediateDirty.add(KindleRealtimeTopic.CONFLICTS)
        }
        val cacheImmediate = KindleChangeSignal.PLAN_CHANGED in signals || cacheStateChanged
        val cacheProgress = !cacheImmediate && cacheProgressChanged
        if (cacheImmediate) immediateDirty.add(KindleRealtimeTopic.CACHE)

        var shouldWakeAggregator = false
        val currentMs = nowMillis()
        synchronized(stateLock) {
            if (immediateDirty.isNotEmpty()) {
                if (cacheImmediate) {
                    topicSignalSeq.getValue(KindleRealtimeTopic.CACHE).incrementAndGet()
                    cacheImmediatePending = true
                    cacheProgressNotBeforeMs = 0L
                }
                dirtyTopics.addAll(immediateDirty)
                if (KindleRealtimeTopic.DEVICES in immediateDirty) {
                    deviceSeenPending = false
                    deviceSeenEligibleAtMs = 0L
                    lastDeviceSeenPromotedMs = currentMs
                }
                if (hasSubscriberForAny(immediateDirty)) {
                    shouldWakeAggregator = true
                }
            }

            if (KindleChangeSignal.DEVICE_SEEN_CHANGED in signals &&
                KindleChangeSignal.DEVICES_CHANGED !in signals
            ) {
                val elapsed = currentMs - lastDeviceSeenPromotedMs
                if (lastDeviceSeenPromotedMs == 0L || elapsed >= deviceSeenThrottleMs) {
                    lastDeviceSeenPromotedMs = currentMs
                    deviceSeenPending = false
                    deviceSeenEligibleAtMs = 0L
                    topicSignalSeq.getValue(KindleRealtimeTopic.DEVICES).incrementAndGet()
                    dirtyTopics.add(KindleRealtimeTopic.DEVICES)
                    if (hasSubscriberForAny(EnumSet.of(KindleRealtimeTopic.DEVICES))) {
                        shouldWakeAggregator = true
                    }
                } else {
                    // Stay throttled: do NOT increment topicSignalSeq or add to dirtyTopics yet.
                    deviceSeenPending = true
                    val targetAt = lastDeviceSeenPromotedMs + deviceSeenThrottleMs
                    if (deviceSeenEligibleAtMs == 0L || targetAt < deviceSeenEligibleAtMs) {
                        deviceSeenEligibleAtMs = targetAt
                    }
                    if (hasSubscriberForAny(EnumSet.of(KindleRealtimeTopic.DEVICES))) {
                        shouldWakeAggregator = true
                    }
                }
            }

        }
        if (cacheProgress) notifyCacheProgressThrottled()
        if (shouldWakeAggregator) {
            aggregatorWakeups.trySend(Unit)
        }
    }

    fun onMediaPrefetchStatusChanged() {
        invalidateCacheTasksNow()
    }

    fun onMediaPrefetchProgressChanged() {
        notifyCacheProgressThrottled()
    }

    private fun invalidateCacheTasksNow() {
        val wakeAggregator: Boolean
        synchronized(stateLock) {
            topicSignalSeq.getValue(KindleRealtimeTopic.CACHE).incrementAndGet()
            dirtyTopics.add(KindleRealtimeTopic.CACHE)
            cacheImmediatePending = true
            cacheProgressNotBeforeMs = 0L
            wakeAggregator = hasSubscriberForAny(setOf(KindleRealtimeTopic.CACHE))
        }
        if (wakeAggregator) aggregatorWakeups.trySend(Unit)
    }

    private fun notifyCacheProgressThrottled() {
        val currentMs = nowMillis()
        val wakeAggregator: Boolean
        synchronized(stateLock) {
            topicSignalSeq.getValue(KindleRealtimeTopic.CACHE).incrementAndGet()
            dirtyTopics.add(KindleRealtimeTopic.CACHE)
            if (!cacheImmediatePending) {
                cacheProgressNotBeforeMs = if (lastCacheQueryMs < 0L) 0L else lastCacheQueryMs + cacheProgressThrottleMs
            }
            wakeAggregator = hasSubscriberForAny(setOf(KindleRealtimeTopic.CACHE))
        }
        if (wakeAggregator) aggregatorWakeups.trySend(Unit)
    }

    /**
     * Serialize scheduler draft evaluation with Hub draft refreshes under the same Mutex.
     */
    internal suspend fun <T> withDraftRefreshLock(block: suspend () -> T): T =
        topicRefreshLocks.getValue(KindleRealtimeTopic.DRAFT).withLock { block() }

    /**
     * Reuse the draft already evaluated by [KindleAutoPublishScheduler], strictly guarded by
     * monotonic signal sequence (`planSeqBeforeEval > committedSeq`).
     */
    internal fun onSchedulerDraftEvaluated(draft: KindleDraftResponse, planSeqBeforeEval: Long) {
        var changed = false
        var stillDirty = false
        synchronized(stateLock) {
            val committedSeq = lastCommittedSeq.getValue(KindleRealtimeTopic.DRAFT)
            val currentSeq = topicSignalSeq.getValue(KindleRealtimeTopic.DRAFT).get()
            if (planSeqBeforeEval <= committedSeq) {
                if (currentSeq > committedSeq) {
                    dirtyTopics.add(KindleRealtimeTopic.DRAFT)
                    stillDirty = true
                }
            } else {
                val clearedError = topicLastErrors.remove(KindleRealtimeTopic.DRAFT) != null
                if (draft != cachedDraft || clearedError) {
                    cachedDraft = draft
                    globalRevision++
                    draftRev = globalRevision
                    changed = true
                }
                lastCommittedSeq[KindleRealtimeTopic.DRAFT] = planSeqBeforeEval
                topicFailureCounts.remove(KindleRealtimeTopic.DRAFT)
                topicRetryNotBeforeMs.remove(KindleRealtimeTopic.DRAFT)
                if (currentSeq == planSeqBeforeEval) {
                    dirtyTopics.remove(KindleRealtimeTopic.DRAFT)
                } else {
                    dirtyTopics.add(KindleRealtimeTopic.DRAFT)
                    stillDirty = true
                }
            }
        }
        if (changed) notifySubscribers(EnumSet.of(KindleRealtimeTopic.DRAFT))
        if (stillDirty && hasSubscriberForAny(EnumSet.of(KindleRealtimeTopic.DRAFT))) {
            aggregatorWakeups.trySend(Unit)
        }
    }

    internal fun currentPlanSignalSeq(): Long =
        topicSignalSeq.getValue(KindleRealtimeTopic.DRAFT).get()

    fun tryRegister(
        sessionId: String,
        topics: Set<KindleRealtimeTopic>,
        onDisconnect: (CloseReason) -> Unit,
    ): Subscription? {
        while (true) {
            val currentTotal = totalConnections.get()
            if (currentTotal >= maxGlobalConnections) return null
            if (totalConnections.compareAndSet(currentTotal, currentTotal + 1)) break
        }
        var allowed = false
        sessionConnections.compute(sessionId) { _, existing ->
            val current = existing ?: 0
            if (current >= maxSessionConnections) {
                allowed = false
                existing
            } else {
                allowed = true
                current + 1
            }
        }
        if (!allowed) {
            totalConnections.decrementAndGet()
            return null
        }
        val subscription = Subscription(
            id = UUID.randomUUID().toString(),
            sessionId = sessionId,
            initialTopics = topics,
            onDisconnect = onDisconnect,
        )
        subscribers.add(subscription)
        return subscription
    }

    fun unregister(subscription: Subscription) {
        if (!subscribers.remove(subscription)) return
        totalConnections.updateAndGet { (it - 1).coerceAtLeast(0) }
        sessionConnections.compute(subscription.sessionId) { _, existing ->
            val next = (existing ?: 0) - 1
            if (next <= 0) null else next
        }
        subscription.wakeups.close()
    }

    fun disconnectSession(sessionId: String, reason: CloseReason = CloseReason(4401, "会话已失效")) {
        for (sub in subscribers.toList()) {
            if (sub.sessionId == sessionId) {
                sub.markDisconnected(reason)
            }
        }
    }

    /**
     * Warm missing/dirty topics while respecting per-topic retry backoff and device-seen throttle
     * (unless `forceRefresh = true`), and isolating per-topic errors.
     */
    internal suspend fun ensureTopicsReady(
        topics: Set<KindleRealtimeTopic>,
        forceRefresh: Boolean = false,
    ): Map<KindleRealtimeTopic, String> {
        val currentMs = nowMillis()
        val toRefresh = EnumSet.noneOf(KindleRealtimeTopic::class.java)
        val failures = mutableMapOf<KindleRealtimeTopic, String>()

        synchronized(stateLock) {
            for (topic in topics) {
                if (topic == KindleRealtimeTopic.AUTO) continue
                val missing = isTopicMissingLocked(topic)

                if (forceRefresh) {
                    topicSignalSeq.getValue(topic).incrementAndGet()
                    dirtyTopics.add(topic)
                    topicRetryNotBeforeMs.remove(topic)
                    if (topic == KindleRealtimeTopic.DEVICES) {
                        deviceSeenPending = false
                        deviceSeenEligibleAtMs = 0L
                        lastDeviceSeenPromotedMs = currentMs
                    }
                    if (topic == KindleRealtimeTopic.CACHE) {
                        cacheProgressNotBeforeMs = 0L
                    }
                    toRefresh.add(topic)
                    continue
                }

                // Promote expired deviceSeenPending if its throttle window has already elapsed.
                if (topic == KindleRealtimeTopic.DEVICES && deviceSeenPending && currentMs >= deviceSeenEligibleAtMs) {
                    deviceSeenPending = false
                    deviceSeenEligibleAtMs = 0L
                    lastDeviceSeenPromotedMs = currentMs
                    topicSignalSeq.getValue(KindleRealtimeTopic.DEVICES).incrementAndGet()
                    dirtyTopics.add(KindleRealtimeTopic.DEVICES)
                }

                if (!missing && topic !in dirtyTopics) continue

                val retryAt = topicRetryNotBeforeMs[topic] ?: 0L
                if (currentMs < retryAt) {
                    // Respect per-topic backoff on non-forced snapshots; surface persisted error.
                    topicLastErrors[topic]?.let { failures[topic] = it }
                    continue
                }
                toRefresh.add(topic)
            }
        }

        for (topic in toRefresh) {
            val failure = refreshTopic(topic, forceRefresh = forceRefresh)
            if (failure != null) {
                failures[topic] = failure
            }
        }
        if (failures.isNotEmpty() && hasSubscriberForAny(failures.keys)) {
            aggregatorWakeups.trySend(Unit)
        }
        return failures
    }

    internal suspend fun buildSnapshot(
        topics: Set<KindleRealtimeTopic>,
        forceRefresh: Boolean = false,
    ): SnapshotResult {
        ensureTopicsReady(topics, forceRefresh = forceRefresh)
        return readCachedEnvelope("snapshot", topics)
    }

    internal fun buildPendingUpdate(subscription: Subscription): SnapshotResult? {
        val revs = currentTopicRevisions()
        val pending = subscription.pendingTopics(revs)
        if (pending.isEmpty()) return null
        return readCachedEnvelope("update", pending)
    }

    internal fun ensureDirtyTopicsRefreshedFor(topics: Set<KindleRealtimeTopic>) {
        val needed = synchronized(stateLock) {
            topics.any {
                it != KindleRealtimeTopic.AUTO &&
                    (it in dirtyTopics || (it == KindleRealtimeTopic.DEVICES && deviceSeenPending))
            }
        }
        if (needed) aggregatorWakeups.trySend(Unit)
    }

    private fun isTopicMissingLocked(topic: KindleRealtimeTopic): Boolean = when (topic) {
        KindleRealtimeTopic.DRAFT -> cachedDraft == null
        KindleRealtimeTopic.DEVICES -> cachedDevices == null
        KindleRealtimeTopic.CONFLICTS -> cachedConflicts == null
        KindleRealtimeTopic.CACHE -> cachedCache == null
        KindleRealtimeTopic.AUTO -> false
    }

    private fun currentTopicRevisions(): Map<KindleRealtimeTopic, Long> = synchronized(stateLock) {
        mapOf(
            KindleRealtimeTopic.AUTO to autoRev,
            KindleRealtimeTopic.DRAFT to draftRev,
            KindleRealtimeTopic.DEVICES to devicesRev,
            KindleRealtimeTopic.CONFLICTS to conflictsRev,
            KindleRealtimeTopic.CACHE to cacheRev,
        )
    }

    internal fun readCachedEnvelope(
        type: String,
        topics: Set<KindleRealtimeTopic>,
    ): SnapshotResult =
        synchronized(stateLock) {
            val revisions = mutableMapOf<KindleRealtimeTopic, Long>()
            val wireRevisions = mutableMapOf<String, Long>()
            val wireErrors = mutableMapOf<String, String>()
            var auto: KindleAutoPublishStatus? = null
            var draft: KindleDraftResponse? = null
            var devices: List<KindleDeviceSummary>? = null
            var conflicts: List<KindleProgressConflict>? = null
            var cache: KindleCacheSnapshot? = null

            if (KindleRealtimeTopic.AUTO in topics) {
                auto = cachedAuto
                revisions[KindleRealtimeTopic.AUTO] = autoRev
                wireRevisions[KindleRealtimeTopic.AUTO.wire] = autoRev
            }
            if (KindleRealtimeTopic.DRAFT in topics) {
                if (cachedDraft != null) draft = cachedDraft
                if (draftRev > 0L) {
                    revisions[KindleRealtimeTopic.DRAFT] = draftRev
                    wireRevisions[KindleRealtimeTopic.DRAFT.wire] = draftRev
                }
                topicLastErrors[KindleRealtimeTopic.DRAFT]?.let { wireErrors[KindleRealtimeTopic.DRAFT.wire] = it }
            }
            if (KindleRealtimeTopic.DEVICES in topics) {
                if (cachedDevices != null) devices = cachedDevices
                if (devicesRev > 0L) {
                    revisions[KindleRealtimeTopic.DEVICES] = devicesRev
                    wireRevisions[KindleRealtimeTopic.DEVICES.wire] = devicesRev
                }
                topicLastErrors[KindleRealtimeTopic.DEVICES]?.let { wireErrors[KindleRealtimeTopic.DEVICES.wire] = it }
            }
            if (KindleRealtimeTopic.CONFLICTS in topics) {
                if (cachedConflicts != null) conflicts = cachedConflicts
                if (conflictsRev > 0L) {
                    revisions[KindleRealtimeTopic.CONFLICTS] = conflictsRev
                    wireRevisions[KindleRealtimeTopic.CONFLICTS.wire] = conflictsRev
                }
                topicLastErrors[KindleRealtimeTopic.CONFLICTS]?.let { wireErrors[KindleRealtimeTopic.CONFLICTS.wire] = it }
            }
            if (KindleRealtimeTopic.CACHE in topics) {
                if (cachedCache != null) cache = cachedCache
                if (cacheRev > 0L) {
                    revisions[KindleRealtimeTopic.CACHE] = cacheRev
                    wireRevisions[KindleRealtimeTopic.CACHE.wire] = cacheRev
                }
                topicLastErrors[KindleRealtimeTopic.CACHE]?.let { wireErrors[KindleRealtimeTopic.CACHE.wire] = it }
            }
            SnapshotResult(
                envelope = KindleRealtimeEnvelope(
                    type = type,
                    epoch = epoch,
                    revision = globalRevision,
                    topicRevisions = wireRevisions,
                    topicErrors = wireErrors,
                    data = KindleRealtimeData(
                        auto = auto,
                        draft = draft,
                        devices = devices,
                        conflicts = conflicts,
                        cache = cache,
                    ),
                ),
                topicRevisions = revisions,
            )
        }

    private fun setTopicRevisionLocked(topic: KindleRealtimeTopic, rev: Long) {
        when (topic) {
            KindleRealtimeTopic.AUTO -> autoRev = rev
            KindleRealtimeTopic.DRAFT -> draftRev = rev
            KindleRealtimeTopic.DEVICES -> devicesRev = rev
            KindleRealtimeTopic.CONFLICTS -> conflictsRev = rev
            KindleRealtimeTopic.CACHE -> cacheRev = rev
        }
    }

    private fun recordTopicFailure(topic: KindleRealtimeTopic, message: String) {
        val currentMs = nowMillis()
        var errorChanged = false
        synchronized(stateLock) {
            dirtyTopics.add(topic)
            val failures = (topicFailureCounts[topic] ?: 0) + 1
            topicFailureCounts[topic] = failures
            val exponent = (failures - 1).coerceAtMost(5)
            val backoffMs = (AGGREGATOR_ERROR_BASE_DELAY_MS shl exponent)
                .coerceAtMost(AGGREGATOR_ERROR_MAX_DELAY_MS)
            topicRetryNotBeforeMs[topic] = currentMs + backoffMs
            if (topicLastErrors[topic] != message) {
                topicLastErrors[topic] = message
                globalRevision++
                setTopicRevisionLocked(topic, globalRevision)
                errorChanged = true
            }
        }
        if (errorChanged) {
            notifySubscribers(EnumSet.of(topic))
        }
    }

    private suspend fun aggregatorLoop() {
        while (scope.isActive) {
            val currentMs = nowMillis()
            var nextScheduledAtMs: Long? = null
            val dueNow = EnumSet.noneOf(KindleRealtimeTopic::class.java)

            synchronized(stateLock) {
                val activeInterest = activeSubscribedTopics()

                // Promote throttled deviceSeenPending into dirtyTopics ONLY once the 10s window elapses.
                if (deviceSeenPending && KindleRealtimeTopic.DEVICES in activeInterest) {
                    if (currentMs >= deviceSeenEligibleAtMs) {
                        deviceSeenPending = false
                        lastDeviceSeenPromotedMs = currentMs
                        deviceSeenEligibleAtMs = 0L
                        topicSignalSeq.getValue(KindleRealtimeTopic.DEVICES).incrementAndGet()
                        dirtyTopics.add(KindleRealtimeTopic.DEVICES)
                    } else {
                        nextScheduledAtMs = deviceSeenEligibleAtMs
                    }
                }

                for (topic in dirtyTopics) {
                    if (topic == KindleRealtimeTopic.AUTO || topic !in activeInterest) continue
                    val retryAt = topicRetryNotBeforeMs[topic] ?: 0L
                    val notBeforeMs = if (topic == KindleRealtimeTopic.CACHE) {
                        maxOf(retryAt, cacheProgressNotBeforeMs)
                    } else {
                        retryAt
                    }
                    if (currentMs >= notBeforeMs) {
                        dueNow.add(topic)
                    } else if (nextScheduledAtMs == null || notBeforeMs < nextScheduledAtMs) {
                        nextScheduledAtMs = notBeforeMs
                    }
                }
            }

            if (dueNow.isEmpty()) {
                val waitMs = nextScheduledAtMs?.let { (it - nowMillis()).coerceAtLeast(1L) }
                if (waitMs == null) {
                    aggregatorWakeups.receive()
                } else {
                    withTimeoutOrNull(waitMs) {
                        aggregatorWakeups.receive()
                    }
                }
                delay(AGGREGATOR_COALESCE_MS)
                while (aggregatorWakeups.tryReceive().isSuccess) { /* drained */ }
                continue
            }

            while (aggregatorWakeups.tryReceive().isSuccess) { /* drained */ }

            for (topic in dueNow) {
                refreshTopic(topic, forceRefresh = false)
            }
        }
    }

    /**
     * Refresh a single topic under its per-topic Mutex with re-checked eligibility, strict
     * monotonic sequence-guarded commit (`seqBefore > lastCommittedSeq`), and serialized failure
     * recording inside the lock so queued callers can neither bypass backoff nor race with recovery.
     */
    private suspend fun refreshTopic(topic: KindleRealtimeTopic, forceRefresh: Boolean): String? {
        val lock = topicRefreshLocks[topic] ?: return null
        return lock.withLock {
            val currentMs = nowMillis()
            val blockedError: String? = synchronized(stateLock) {
                if (forceRefresh) return@synchronized null
                val retryAt = topicRetryNotBeforeMs[topic] ?: 0L
                if (currentMs < retryAt) {
                    return@synchronized topicLastErrors[topic] ?: "读取 ${topic.wire} 状态失败"
                }
                if (!isTopicMissingLocked(topic) && topic !in dirtyTopics) {
                    return@synchronized ""
                }
                null
            }
            if (blockedError != null) {
                return@withLock blockedError.takeIf { it.isNotEmpty() }
            }

            val seqBefore = topicSignalSeq.getValue(topic).get()
            if (topic == KindleRealtimeTopic.CACHE) {
                synchronized(stateLock) {
                    lastCacheQueryMs = nowMillis()
                    cacheImmediatePending = false
                    cacheProgressNotBeforeMs = 0L
                }
            }
            var changed = false
            var stillDirty = false
            try {
                when (topic) {
                    KindleRealtimeTopic.DRAFT -> {
                        val freshDraft = withContext(Dispatchers.IO) { service.draft() }
                        synchronized(stateLock) {
                            val committedSeq = lastCommittedSeq.getValue(topic)
                            val currentSeq = topicSignalSeq.getValue(topic).get()
                            if (seqBefore > committedSeq) {
                                val clearedError = topicLastErrors.remove(topic) != null
                                if (freshDraft != cachedDraft || clearedError) {
                                    cachedDraft = freshDraft
                                    globalRevision++
                                    draftRev = globalRevision
                                    changed = true
                                }
                                lastCommittedSeq[topic] = seqBefore
                                topicFailureCounts.remove(topic)
                                topicRetryNotBeforeMs.remove(topic)
                                if (currentSeq == seqBefore) {
                                    dirtyTopics.remove(topic)
                                } else {
                                    dirtyTopics.add(topic)
                                    stillDirty = true
                                }
                            } else if (currentSeq > committedSeq) {
                                dirtyTopics.add(topic)
                                stillDirty = true
                            } else {
                                dirtyTopics.remove(topic)
                            }
                        }
                    }
                    KindleRealtimeTopic.DEVICES -> {
                        val freshDevices = withContext(Dispatchers.IO) { service.devices().devices }
                        synchronized(stateLock) {
                            val committedSeq = lastCommittedSeq.getValue(topic)
                            val currentSeq = topicSignalSeq.getValue(topic).get()
                            if (seqBefore > committedSeq) {
                                val clearedError = topicLastErrors.remove(topic) != null
                                if (freshDevices != cachedDevices || clearedError) {
                                    cachedDevices = freshDevices
                                    globalRevision++
                                    devicesRev = globalRevision
                                    changed = true
                                }
                                lastCommittedSeq[topic] = seqBefore
                                topicFailureCounts.remove(topic)
                                topicRetryNotBeforeMs.remove(topic)
                                if (currentSeq == seqBefore) {
                                    dirtyTopics.remove(topic)
                                } else {
                                    dirtyTopics.add(topic)
                                    stillDirty = true
                                }
                            } else if (currentSeq > committedSeq) {
                                dirtyTopics.add(topic)
                                stillDirty = true
                            } else {
                                dirtyTopics.remove(topic)
                            }
                        }
                    }
                    KindleRealtimeTopic.CONFLICTS -> {
                        val freshConflicts = withContext(Dispatchers.IO) { service.conflicts().conflicts }
                        synchronized(stateLock) {
                            val committedSeq = lastCommittedSeq.getValue(topic)
                            val currentSeq = topicSignalSeq.getValue(topic).get()
                            if (seqBefore > committedSeq) {
                                val clearedError = topicLastErrors.remove(topic) != null
                                if (freshConflicts != cachedConflicts || clearedError) {
                                    cachedConflicts = freshConflicts
                                    globalRevision++
                                    conflictsRev = globalRevision
                                    changed = true
                                }
                                lastCommittedSeq[topic] = seqBefore
                                topicFailureCounts.remove(topic)
                                topicRetryNotBeforeMs.remove(topic)
                                if (currentSeq == seqBefore) {
                                    dirtyTopics.remove(topic)
                                } else {
                                    dirtyTopics.add(topic)
                                    stillDirty = true
                                }
                            } else if (currentSeq > committedSeq) {
                                dirtyTopics.add(topic)
                                stillDirty = true
                            } else {
                                dirtyTopics.remove(topic)
                            }
                        }
                    }
                    KindleRealtimeTopic.CACHE -> {
                        val provider = cacheSnapshotProvider
                            ?: throw IllegalStateException("缓存任务数据源尚未初始化")
                        val freshCache = withContext(Dispatchers.IO) { provider() }
                        synchronized(stateLock) {
                            val committedSeq = lastCommittedSeq.getValue(topic)
                            val currentSeq = topicSignalSeq.getValue(topic).get()
                            if (seqBefore > committedSeq) {
                                val clearedError = topicLastErrors.remove(topic) != null
                                if (freshCache != cachedCache || clearedError) {
                                    cachedCache = freshCache
                                    globalRevision++
                                    cacheRev = globalRevision
                                    changed = true
                                }
                                lastCommittedSeq[topic] = seqBefore
                                topicFailureCounts.remove(topic)
                                topicRetryNotBeforeMs.remove(topic)
                                if (currentSeq == seqBefore) {
                                    dirtyTopics.remove(topic)
                                    cacheImmediatePending = false
                                    cacheProgressNotBeforeMs = 0L
                                } else {
                                    dirtyTopics.add(topic)
                                    stillDirty = true
                                }
                            } else if (currentSeq > committedSeq) {
                                dirtyTopics.add(topic)
                                stillDirty = true
                            } else {
                                dirtyTopics.remove(topic)
                                cacheProgressNotBeforeMs = 0L
                            }
                        }
                    }
                    KindleRealtimeTopic.AUTO -> return@withLock null
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Throwable) {
                val msg = error.message?.takeIf { it.isNotBlank() } ?: "读取 ${topic.wire} 状态失败"
                recordTopicFailure(topic, msg)
                log("Kindle realtime refresh failed for ${topic.wire}: $msg")
                return@withLock msg
            }
            if (changed) {
                notifySubscribers(EnumSet.of(topic))
            }
            if (stillDirty && hasSubscriberForAny(EnumSet.of(topic))) {
                aggregatorWakeups.trySend(Unit)
            }
            null
        }
    }

    private fun activeSubscribedTopics(): EnumSet<KindleRealtimeTopic> {
        val out = EnumSet.noneOf(KindleRealtimeTopic::class.java)
        for (sub in subscribers) {
            if (!sub.isDisconnected()) {
                out.addAll(sub.snapshotTopics())
            }
        }
        return out
    }

    private fun hasSubscriberForAny(topics: Set<KindleRealtimeTopic>): Boolean {
        for (sub in subscribers) {
            if (sub.isDisconnected()) continue
            for (topic in topics) {
                if (sub.isInterestedIn(topic)) return true
            }
        }
        return false
    }

    private fun notifySubscribers(changedTopics: Set<KindleRealtimeTopic>) {
        for (sub in subscribers) {
            if (sub.isDisconnected()) continue
            var match = false
            for (topic in changedTopics) {
                if (sub.isInterestedIn(topic)) {
                    match = true
                    break
                }
            }
            if (match) sub.wakeups.trySend(Unit)
        }
    }

    private companion object {
        const val AGGREGATOR_COALESCE_MS = 120L
        const val AGGREGATOR_ERROR_BASE_DELAY_MS = 1_000L
        const val AGGREGATOR_ERROR_MAX_DELAY_MS = 30_000L
    }
}
