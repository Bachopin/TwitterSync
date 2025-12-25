// ==UserScript==
// @name         Twitter Sync to N8N
// @namespace    http://tampermonkey.net/
// @version      2.0
// @description  实时同步 Twitter Web Exporter 捕获的推文到 N8N webhook
// @author       You
// @match        https://twitter.com/*
// @match        https://x.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function() {
    'use strict';

    // ==================== 配置 ====================
    const CONFIG = {
        webhookUrl: 'https://your-n8n-server.com/webhook/your-webhook-id',
        authHeader: 'X-Auth-Token',
        authToken: 'your-secret-token',
        debounceDelay: 2000,
        checkInterval: 3000,
        dbNameBase: 'twitter-web-exporter',
    };

    // ==================== 状态 ====================
    const state = {
        syncedTweetIds: new Set(),
        activeDBName: null,
        lastSyncTime: 0,
        debounceTimer: null,
        lastDBCount: 0,
        totalSynced: 0,
        lastSyncStatus: 'idle', // idle, syncing, success, error
        lastError: '',
        panelVisible: GM_getValue('panelVisible', true),
        syncLiked: GM_getValue('syncLiked', true),
        syncBookmarked: GM_getValue('syncBookmarked', true),
        syncRetweeted: GM_getValue('syncRetweeted', true),
        syncReplied: GM_getValue('syncReplied', true),
    };

    // ==================== 工具函数 ====================
    function getCurrentUser() {
        const meta = window.__META_DATA__ || unsafeWindow?.__META_DATA__;
        return {
            userId: meta?.userId || 'unknown',
            userHash: meta?.userHash || '',
        };
    }

    function getWatchedUsers() {
        const saved = GM_getValue('watchedUsers', '');
        if (!saved) return [];
        // 格式: "id:handle,id:handle" 或旧格式 "handle,handle"
        return saved.split(',').map(s => {
            const trimmed = s.trim();
            if (trimmed.includes(':')) {
                const [id, handle] = trimmed.split(':');
                return { id, handle: handle.toLowerCase() };
            }
            // 兼容旧格式（只有 handle）
            return { id: null, handle: trimmed.toLowerCase() };
        }).filter(u => u.handle);
    }

    function setWatchedUsers(users) {
        // 存储格式: "id:handle,id:handle"
        const str = users.map(u => u.id ? `${u.id}:${u.handle}` : u.handle).join(',');
        GM_setValue('watchedUsers', str);
        updatePanel();
    }

    function addWatchedUser(userId, userHandle) {
        const handle = userHandle.trim().toLowerCase().replace(/^@/, '');
        if (!handle) return;
        const users = getWatchedUsers();
        // 用 id 去重（如果有），否则用 handle
        const exists = users.some(u => (userId && u.id === userId) || (!userId && u.handle === handle));
        if (!exists) {
            users.push({ id: userId || null, handle });
            setWatchedUsers(users);
        }
    }

    function removeWatchedUser(identifier) {
        // identifier 可能是 id 或 handle
        const users = getWatchedUsers().filter(u => u.id !== identifier && u.handle !== identifier);
        setWatchedUsers(users);
    }

    function loadSyncedIds() {
        try {
            const { userId } = getCurrentUser();
            const saved = localStorage.getItem(`twitter-sync-ids-${userId}`);
            if (saved) {
                const data = JSON.parse(saved);
                if (Array.isArray(data)) {
                    data.forEach(id => state.syncedTweetIds.add(id));
                } else {
                    data.ids?.forEach(id => state.syncedTweetIds.add(id));
                    state.lastSyncTime = data.lastSyncTime || 0;
                    state.totalSynced = data.totalSynced || state.syncedTweetIds.size;
                }
            }
        } catch (e) {}
    }

    function saveSyncedIds() {
        const { userId } = getCurrentUser();
        const ids = [...state.syncedTweetIds].slice(-10000);
        localStorage.setItem(`twitter-sync-ids-${userId}`, JSON.stringify({
            ids,
            lastSyncTime: state.lastSyncTime,
            totalSynced: state.totalSynced,
        }));
    }

    // ==================== 数据库操作 ====================
    async function getDBLastUpdate(dbName) {
        return new Promise((resolve) => {
            const request = indexedDB.open(dbName);
            request.onerror = () => resolve(0);
            request.onsuccess = () => {
                const db = request.result;
                try {
                    const tx = db.transaction('tweets', 'readonly');
                    const store = tx.objectStore('tweets');
                    const index = store.index('twe_private_fields.updated_at');
                    const cursorReq = index.openCursor(null, 'prev');
                    cursorReq.onsuccess = (e) => {
                        const cursor = e.target.result;
                        resolve(cursor?.value?.twe_private_fields?.updated_at || 0);
                    };
                    cursorReq.onerror = () => resolve(0);
                } catch (e) {
                    resolve(0);
                }
            };
        });
    }

    async function detectActiveDB() {
        if (state.activeDBName) return state.activeDBName;

        const { userId } = getCurrentUser();
        const candidates = [
            CONFIG.dbNameBase,
            `${CONFIG.dbNameBase}_${userId}`,
            `${CONFIG.dbNameBase}_unknown`,
        ];

        let best = { name: CONFIG.dbNameBase, lastUpdate: 0 };
        for (const name of candidates) {
            const lastUpdate = await getDBLastUpdate(name);
            if (lastUpdate > best.lastUpdate) {
                best = { name, lastUpdate };
            }
        }

        state.activeDBName = best.name;
        return state.activeDBName;
    }

    async function openDB() {
        const dbName = await detectActiveDB();
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(dbName);
            request.onerror = () => reject(request.error);
            request.onsuccess = () => resolve(request.result);
        });
    }

    async function getDBCount() {
        try {
            const db = await openDB();
            return new Promise((resolve) => {
                const tx = db.transaction('tweets', 'readonly');
                const req = tx.objectStore('tweets').count();
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(0);
            });
        } catch (e) {
            return 0;
        }
    }

    async function getRecentTweets(since) {
        try {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction('tweets', 'readonly');
                const index = tx.objectStore('tweets').index('twe_private_fields.updated_at');
                const range = IDBKeyRange.lowerBound(since, true);
                const results = [];
                const cursorReq = index.openCursor(range);
                cursorReq.onsuccess = (e) => {
                    const cursor = e.target.result;
                    if (cursor) {
                        results.push(cursor.value);
                        cursor.continue();
                    } else {
                        resolve(results);
                    }
                };
                cursorReq.onerror = () => reject(cursorReq.error);
            });
        } catch (e) {
            return [];
        }
    }

    // ==================== 同步逻辑 ====================
    function extractTweetData(tweet, syncAccount) {
        try {
            const user = tweet.core?.user_results?.result;
            const legacy = tweet.legacy;
            
            // 1. 基础身份
            const tweet_id = tweet.rest_id;
            const conversation_id = legacy?.conversation_id_str || '';
            
            // 2. 用户信息
            const user_id = user?.rest_id || '';
            const user_handle = user?.legacy?.screen_name || user?.core?.screen_name || '';
            const user_name = user?.legacy?.name || user?.core?.name || '';
            const user_verified = user?.is_blue_verified || false;
            
            // 3. 内容 - 优先长推文
            const full_text = tweet.note_tweet?.note_tweet_results?.result?.text || legacy?.full_text || '';
            const lang = legacy?.lang || '';
            
            // 4. 媒体信息 - 提取并找最高清视频
            const mediaArray = legacy?.extended_entities?.media || legacy?.entities?.media || [];
            const media_info = mediaArray.map(m => {
                let url = m.media_url_https || '';
                
                // 视频/GIF: 找最高码率的 mp4
                if ((m.type === 'video' || m.type === 'animated_gif') && m.video_info?.variants) {
                    const mp4Variants = m.video_info.variants.filter(v => v.content_type === 'video/mp4');
                    if (mp4Variants.length > 0) {
                        const best = mp4Variants.reduce((a, b) => (b.bitrate || 0) > (a.bitrate || 0) ? b : a);
                        url = best.url || url;
                    }
                }
                
                return {
                    type: m.type,
                    url: url,
                    expanded_url: m.expanded_url || '',
                    alt_text: m.ext_alt_text || '',
                    width: m.original_info?.width || 0,
                    height: m.original_info?.height || 0,
                    duration_ms: m.video_info?.duration_millis || null,
                };
            });
            
            // 5. 外链信息
            const urlsArray = legacy?.entities?.urls || [];
            const urls_info = urlsArray.map(u => ({
                expanded_url: u.expanded_url || '',
                display_url: u.display_url || '',
            }));
            
            // 6. 社交关系
            const reply_to_tweet_id = legacy?.in_reply_to_status_id_str || null;
            const reply_to_user_id = legacy?.in_reply_to_user_id_str || null;
            const quoted_tweet_id = legacy?.quoted_status_id_str || null;
            
            // 7. 数据指标
            const likes = legacy?.favorite_count || 0;
            const retweets = legacy?.retweet_count || 0;
            const replies = legacy?.reply_count || 0;
            const quotes = legacy?.quote_count || 0;
            const bookmarks = legacy?.bookmark_count || 0;
            const views = parseInt(tweet.views?.count || '0', 10);
            
            // 8. 时间
            const created_at = legacy?.created_at || '';
            
            // 9. 我的互动状态
            const my_favorited = legacy?.favorited || false;
            const my_bookmarked = legacy?.bookmarked || false;
            const my_retweeted = legacy?.retweeted || false;
            const is_my_reply = !!(legacy?.in_reply_to_status_id_str && user_id === syncAccount.userId);
            
            return {
                // 基础身份
                tweet_id,
                conversation_id,
                // 用户信息
                user_id,
                user_handle,
                user_name,
                user_verified,
                // 内容
                full_text,
                lang,
                // 媒体与外链 (JSON 字符串)
                media_info: JSON.stringify(media_info),
                urls_info: JSON.stringify(urls_info),
                // 社交关系
                reply_to_tweet_id,
                reply_to_user_id,
                quoted_tweet_id,
                // 数据指标
                likes,
                retweets,
                replies,
                quotes,
                bookmarks,
                views,
                // 我的互动状态
                my_favorited,
                my_bookmarked,
                my_retweeted,
                is_my_reply,
                // 时间
                created_at,
                // 同步元数据
                synced_at: new Date().toISOString(),
                sync_account_id: syncAccount.userId,
            };
        } catch (e) {
            console.error('[Twitter Sync] Extract error:', e);
            return null;
        }
    }

    function sendToWebhook(tweets) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'POST',
                url: CONFIG.webhookUrl,
                headers: {
                    'Content-Type': 'application/json',
                    [CONFIG.authHeader]: CONFIG.authToken,
                },
                data: JSON.stringify(tweets),
                onload: (res) => res.status >= 200 && res.status < 300 ? resolve(res) : reject(new Error(`HTTP ${res.status}`)),
                onerror: reject,
            });
        });
    }

    async function syncNewTweets() {
        try {
            state.lastSyncStatus = 'syncing';
            updatePanel();

            const currentUser = getCurrentUser();
            const recentTweets = await getRecentTweets(state.lastSyncTime);
            const watchedUsers = getWatchedUsers();

            let newTweets = recentTweets
                .filter(t => t.rest_id && !state.syncedTweetIds.has(t.rest_id))
                .map(t => extractTweetData(t, currentUser))
                .filter(t => t !== null);

            // 用 user_id 匹配（更稳定），没有 id 时降级用 handle
            if (watchedUsers.length > 0) {
                newTweets = newTweets.filter(t => {
                    // 关注用户的推文
                    const isWatchedUser = watchedUsers.some(u => 
                        (u.id && u.id === t.user_id) || (!u.id && u.handle === t.user_handle.toLowerCase())
                    );
                    // 我互动过的推文（按开关细分）
                    const isLiked = state.syncLiked && t.my_favorited;
                    const isBookmarked = state.syncBookmarked && t.my_bookmarked;
                    const isRetweeted = state.syncRetweeted && t.my_retweeted;
                    const isMyReply = state.syncReplied && t.is_my_reply;
                    
                    return isWatchedUser || isLiked || isBookmarked || isRetweeted || isMyReply;
                });
                
                // 自动补全 user_id：如果关注列表里有只有 handle 没有 id 的，从推文中获取
                let needUpdate = false;
                watchedUsers.forEach(u => {
                    if (!u.id) {
                        const matchedTweet = newTweets.find(t => t.user_handle.toLowerCase() === u.handle);
                        if (matchedTweet && matchedTweet.user_id) {
                            u.id = matchedTweet.user_id;
                            needUpdate = true;
                            console.log(`[Twitter Sync] 自动绑定 @${u.handle} -> ID: ${u.id}`);
                        }
                    }
                });
                if (needUpdate) {
                    setWatchedUsers(watchedUsers);
                }
            } else {
                // 没有关注用户，按互动开关过滤
                const hasAnyInteractionFilter = state.syncLiked || state.syncBookmarked || state.syncRetweeted || state.syncReplied;
                if (hasAnyInteractionFilter) {
                    newTweets = newTweets.filter(t => {
                        const isLiked = state.syncLiked && t.my_favorited;
                        const isBookmarked = state.syncBookmarked && t.my_bookmarked;
                        const isRetweeted = state.syncRetweeted && t.my_retweeted;
                        const isMyReply = state.syncReplied && t.is_my_reply;
                        return isLiked || isBookmarked || isRetweeted || isMyReply;
                    });
                }
            }

            // 更新时间戳
            if (recentTweets.length > 0) {
                const maxTime = Math.max(...recentTweets.map(t => t.twe_private_fields?.updated_at || 0));
                if (maxTime > state.lastSyncTime) state.lastSyncTime = maxTime;
            }

            if (newTweets.length === 0) {
                state.lastSyncStatus = 'idle';
                updatePanel();
                return;
            }

            await sendToWebhook(newTweets);

            newTweets.forEach(t => state.syncedTweetIds.add(t.tweet_id));
            state.totalSynced += newTweets.length;
            saveSyncedIds();

            state.lastSyncStatus = 'success';
            state.lastError = '';
            console.log(`[Twitter Sync] ✓ 同步 ${newTweets.length} 条`);
        } catch (e) {
            state.lastSyncStatus = 'error';
            state.lastError = e.message || String(e);
            console.error('[Twitter Sync] 同步失败:', e);
        }
        updatePanel();
    }

    function debouncedSync() {
        if (state.debounceTimer) clearTimeout(state.debounceTimer);
        state.debounceTimer = setTimeout(() => {
            state.debounceTimer = null;
            syncNewTweets();
        }, CONFIG.debounceDelay);
    }

    async function checkForChanges() {
        const currentCount = await getDBCount();
        if (currentCount > state.lastDBCount) {
            state.lastDBCount = currentCount;
            debouncedSync();
        } else if (currentCount !== state.lastDBCount) {
            state.lastDBCount = currentCount;
        }
        updatePanel();
    }

    // ==================== UI 面板 ====================
    function createPanel() {
        const styles = `
            #tws-toggle {
                position: fixed;
                left: 8px;
                bottom: 120px;
                width: 36px;
                height: 36px;
                border-radius: 50%;
                background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
                border: none;
                cursor: pointer;
                display: flex;
                align-items: center;
                justify-content: center;
                box-shadow: 0 2px 10px rgba(102, 126, 234, 0.4);
                z-index: 9999;
                transition: transform 0.2s, box-shadow 0.2s;
            }
            #tws-toggle:hover {
                transform: scale(1.1);
                box-shadow: 0 4px 15px rgba(102, 126, 234, 0.6);
            }
            #tws-toggle svg {
                width: 20px;
                height: 20px;
                fill: white;
            }
            #tws-panel {
                position: fixed;
                left: 8px;
                bottom: 165px;
                width: 280px;
                background: #1a1a2e;
                border-radius: 12px;
                box-shadow: 0 4px 20px rgba(0, 0, 0, 0.3);
                z-index: 9998;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                font-size: 13px;
                color: #e0e0e0;
                overflow: hidden;
                transition: opacity 0.2s, transform 0.2s;
            }
            #tws-panel.hidden {
                opacity: 0;
                transform: translateY(10px);
                pointer-events: none;
            }
            .tws-header {
                background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
                padding: 12px 15px;
                font-weight: 600;
                font-size: 14px;
                display: flex;
                align-items: center;
                gap: 8px;
            }
            .tws-header svg {
                width: 18px;
                height: 18px;
                fill: white;
            }
            .tws-body {
                padding: 12px 15px;
            }
            .tws-stat {
                display: flex;
                justify-content: space-between;
                padding: 8px 0;
                border-bottom: 1px solid #2a2a4a;
            }
            .tws-stat:last-child {
                border-bottom: none;
            }
            .tws-stat-label {
                color: #888;
            }
            .tws-stat-value {
                font-weight: 500;
                color: #fff;
            }
            .tws-status {
                display: inline-flex;
                align-items: center;
                gap: 6px;
            }
            .tws-dot {
                width: 8px;
                height: 8px;
                border-radius: 50%;
            }
            .tws-dot.idle { background: #888; }
            .tws-dot.syncing { background: #f59e0b; animation: pulse 1s infinite; }
            .tws-dot.success { background: #10b981; }
            .tws-dot.error { background: #ef4444; }
            @keyframes pulse {
                0%, 100% { opacity: 1; }
                50% { opacity: 0.5; }
            }
            .tws-section {
                margin-top: 12px;
                padding-top: 12px;
                border-top: 1px solid #2a2a4a;
            }
            .tws-section-title {
                font-size: 11px;
                text-transform: uppercase;
                color: #666;
                margin-bottom: 8px;
                letter-spacing: 0.5px;
                display: flex;
                justify-content: space-between;
                align-items: center;
            }
            .tws-users {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
                max-height: 120px;
                overflow-y: auto;
            }
            .tws-user-tag {
                background: #2a2a4a;
                padding: 4px 8px 4px 10px;
                border-radius: 12px;
                font-size: 12px;
                color: #a78bfa;
                display: inline-flex;
                align-items: center;
                gap: 4px;
            }
            .tws-user-tag .tws-remove {
                width: 14px;
                height: 14px;
                border-radius: 50%;
                background: #3a3a5a;
                border: none;
                color: #888;
                cursor: pointer;
                display: flex;
                align-items: center;
                justify-content: center;
                font-size: 10px;
                line-height: 1;
                padding: 0;
            }
            .tws-user-tag .tws-remove:hover {
                background: #ef4444;
                color: white;
            }
            .tws-add-user {
                display: flex;
                gap: 6px;
                margin-top: 8px;
            }
            .tws-add-user input {
                flex: 1;
                background: #2a2a4a;
                border: 1px solid #3a3a5a;
                border-radius: 6px;
                padding: 6px 10px;
                color: #e0e0e0;
                font-size: 12px;
                outline: none;
            }
            .tws-add-user input:focus {
                border-color: #667eea;
            }
            .tws-add-user input::placeholder {
                color: #666;
            }
            .tws-add-user button {
                background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
                border: none;
                border-radius: 6px;
                padding: 6px 12px;
                color: white;
                cursor: pointer;
                font-size: 12px;
            }
            .tws-add-user button:hover {
                filter: brightness(1.1);
            }
            .tws-user-count {
                background: #3a3a5a;
                padding: 2px 8px;
                border-radius: 10px;
                font-size: 11px;
                color: #a78bfa;
            }
            .tws-btn {
                width: 100%;
                padding: 10px;
                border: none;
                border-radius: 8px;
                cursor: pointer;
                font-size: 13px;
                font-weight: 500;
                transition: background 0.2s;
                margin-top: 8px;
            }
            .tws-btn-primary {
                background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
                color: white;
            }
            .tws-btn-primary:hover {
                filter: brightness(1.1);
            }
            .tws-btn-danger {
                background: #2a2a4a;
                color: #ef4444;
            }
            .tws-btn-danger:hover {
                background: #3a2a3a;
            }
            .tws-error {
                background: #2a1a1a;
                color: #ef4444;
                padding: 8px 10px;
                border-radius: 6px;
                font-size: 12px;
                margin-top: 8px;
                word-break: break-all;
            }
        `;

        const styleEl = document.createElement('style');
        styleEl.textContent = styles;
        document.head.appendChild(styleEl);

        // 切换按钮
        const toggle = document.createElement('button');
        toggle.id = 'tws-toggle';
        toggle.innerHTML = `<svg viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"/></svg>`;
        toggle.onclick = () => {
            state.panelVisible = !state.panelVisible;
            GM_setValue('panelVisible', state.panelVisible);
            updatePanel();
        };
        document.body.appendChild(toggle);

        // 面板
        const panel = document.createElement('div');
        panel.id = 'tws-panel';
        panel.innerHTML = `
            <div class="tws-header">
                <svg viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"/></svg>
                Twitter Sync
            </div>
            <div class="tws-body">
                <div class="tws-stat">
                    <span class="tws-stat-label">状态</span>
                    <span class="tws-stat-value tws-status">
                        <span class="tws-dot" id="tws-status-dot"></span>
                        <span id="tws-status-text">就绪</span>
                    </span>
                </div>
                <div class="tws-stat">
                    <span class="tws-stat-label">数据库</span>
                    <span class="tws-stat-value" id="tws-db-count">0 条</span>
                </div>
                <div class="tws-stat">
                    <span class="tws-stat-label">已同步</span>
                    <span class="tws-stat-value" id="tws-synced-count">0 条</span>
                </div>
                <div class="tws-stat">
                    <span class="tws-stat-label">本次会话</span>
                    <span class="tws-stat-value" id="tws-session-count">0 条</span>
                </div>
                <div class="tws-section">
                    <div class="tws-section-title">
                        <span>关注用户</span>
                        <span class="tws-user-count" id="tws-user-count">0</span>
                    </div>
                    <div class="tws-users" id="tws-users"></div>
                    <div class="tws-add-user">
                        <input type="text" id="tws-add-input" placeholder="输入用户名（不带@）">
                        <button id="tws-add-btn">添加</button>
                    </div>
                </div>
                <div class="tws-section">
                    <div class="tws-section-title"><span>同步我的互动</span></div>
                    <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:6px">
                        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px">
                            <input type="checkbox" id="tws-sync-liked" style="width:14px;height:14px;accent-color:#667eea">
                            <span>❤️ 点赞</span>
                        </label>
                        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px">
                            <input type="checkbox" id="tws-sync-bookmarked" style="width:14px;height:14px;accent-color:#667eea">
                            <span>🔖 收藏</span>
                        </label>
                        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px">
                            <input type="checkbox" id="tws-sync-retweeted" style="width:14px;height:14px;accent-color:#667eea">
                            <span>🔁 转发</span>
                        </label>
                        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px">
                            <input type="checkbox" id="tws-sync-replied" style="width:14px;height:14px;accent-color:#667eea">
                            <span>💬 评论</span>
                        </label>
                    </div>
                </div>
                <div id="tws-error-box"></div>
                <button class="tws-btn tws-btn-danger" id="tws-clear">清空同步记录</button>
            </div>
        `;
        document.body.appendChild(panel);

        // 事件绑定
        document.getElementById('tws-add-btn').onclick = () => {
            const input = document.getElementById('tws-add-input');
            // 只输入 handle，id 后续从推文中自动补全
            addWatchedUser(null, input.value);
            input.value = '';
        };

        document.getElementById('tws-add-input').onkeydown = (e) => {
            if (e.key === 'Enter') {
                const input = e.target;
                addWatchedUser(null, input.value);
                input.value = '';
            }
        };

        // 用事件委托处理删除
        document.getElementById('tws-users').onclick = (e) => {
            if (e.target.classList.contains('tws-remove')) {
                const identifier = e.target.dataset.id || e.target.dataset.handle;
                removeWatchedUser(identifier);
            }
        };

        document.getElementById('tws-clear').onclick = () => {
            if (confirm('确定清空同步记录？')) {
                state.syncedTweetIds.clear();
                state.totalSynced = 0;
                state.lastSyncTime = 0;
                saveSyncedIds();
                updatePanel();
            }
        };

        // 互动同步开关
        ['Liked', 'Bookmarked', 'Retweeted', 'Replied'].forEach(type => {
            document.getElementById(`tws-sync-${type.toLowerCase()}`).onclick = (e) => {
                state[`sync${type}`] = e.target.checked;
                GM_setValue(`sync${type}`, e.target.checked);
            };
        });
    }

    let sessionSynced = 0;
    function updatePanel() {
        const panel = document.getElementById('tws-panel');
        if (!panel) return;

        panel.classList.toggle('hidden', !state.panelVisible);

        const statusDot = document.getElementById('tws-status-dot');
        const statusText = document.getElementById('tws-status-text');
        const statusMap = {
            idle: ['idle', '就绪'],
            syncing: ['syncing', '同步中...'],
            success: ['success', '成功'],
            error: ['error', '失败'],
        };
        const [dotClass, text] = statusMap[state.lastSyncStatus] || statusMap.idle;
        statusDot.className = `tws-dot ${dotClass}`;
        statusText.textContent = text;

        document.getElementById('tws-db-count').textContent = `${state.lastDBCount} 条`;
        document.getElementById('tws-synced-count').textContent = `${state.syncedTweetIds.size} 条`;
        document.getElementById('tws-session-count').textContent = `${state.totalSynced - (sessionSynced || (sessionSynced = state.totalSynced - state.syncedTweetIds.size + state.syncedTweetIds.size))} 条`;
        
        // 简化：本次会话就用 totalSynced 减去启动时的值
        const users = getWatchedUsers();
        const usersEl = document.getElementById('tws-users');
        document.getElementById('tws-user-count').textContent = users.length;
        
        if (users.length > 0) {
            usersEl.innerHTML = users.map(u => {
                const idAttr = u.id ? `data-id="${u.id}"` : `data-handle="${u.handle}"`;
                return `<span class="tws-user-tag">@${u.handle}<button class="tws-remove" ${idAttr}>×</button></span>`;
            }).join('');
        } else {
            usersEl.innerHTML = '<span style="color:#666;font-size:12px">未设置，将同步所有用户</span>';
        }

        const errorBox = document.getElementById('tws-error-box');
        errorBox.innerHTML = state.lastError ? `<div class="tws-error">${state.lastError}</div>` : '';

        // 互动同步开关状态
        document.getElementById('tws-sync-liked').checked = state.syncLiked;
        document.getElementById('tws-sync-bookmarked').checked = state.syncBookmarked;
        document.getElementById('tws-sync-retweeted').checked = state.syncRetweeted;
        document.getElementById('tws-sync-replied').checked = state.syncReplied;
    }

    // ==================== 初始化 ====================
    async function init() {
        console.log('[Twitter Sync] 启动...');
        
        await detectActiveDB();
        loadSyncedIds();
        
        state.lastDBCount = await getDBCount();
        sessionSynced = state.totalSynced;

        createPanel();
        updatePanel();

        setInterval(checkForChanges, CONFIG.checkInterval);
        setTimeout(syncNewTweets, 3000);

        console.log(`[Twitter Sync] 就绪 | DB: ${state.activeDBName} | 已同步: ${state.syncedTweetIds.size}`);
    }

    // 等待页面加载完成
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
