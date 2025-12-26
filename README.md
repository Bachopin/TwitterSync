# Twitter Sync to N8N

一个油猴脚本，配合 [Twitter Web Exporter](https://github.com/prinsss/twitter-web-exporter) 使用，将捕获的推文实时同步到 N8N webhook。

## 功能

- 🔄 实时同步推文到你的服务器
- 👥 关注特定用户，只同步他们的推文
- ❤️ 同步你点赞/收藏/转发/评论的推文（4 个独立开关）
- 🎛️ 美观的控制面板
- 🔐 支持 Header Auth 认证
- 📊 增量同步，不重复发送
- 🤖 自动滚动功能（可配置工作/休息周期）

## 安装

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 浏览器扩展
2. 安装 [Twitter Web Exporter](https://greasyfork.org/en/scripts/492218-twitter-web-exporter)
3. 安装本脚本：点击 [twitter-sync-server.user.js](./twitter-sync-server.user.js) 然后点击 "Raw"

## 配置

在脚本顶部修改 `CONFIG` 对象：

```javascript
const CONFIG = {
    webhookUrl: 'https://your-n8n-server.com/webhook/xxx',
    authHeader: 'X-Auth-Token',
    authToken: 'your-secret-token',
    // ...
};
```

## 使用

1. 打开 Twitter/X
2. 左下角会出现一个紫色按钮，点击显示/隐藏控制面板
3. 在面板中添加要关注的用户
4. 勾选要同步的互动类型（点赞/收藏/转发/评论）
5. 正常刷推，脚本会自动同步

### 自动滚动

面板底部有自动滚动功能：
- 间隔：每次滚动的时间间隔（秒）
- 工作：持续滚动的时长（分钟）
- 休息：暂停滚动的时长（分钟）

滚动行为模拟真人：
- 随机滚动距离
- 偶尔往回滚（模拟回看）
- 偶尔停顿更久（模拟阅读）
- 到底自动停止

## 同步的数据字段

| 字段 | 说明 |
|------|------|
| tweet_id | 推文 ID |
| conversation_id | 会话 ID |
| user_id | 用户 ID |
| user_handle | 用户名 |
| user_name | 显示名称 |
| user_verified | 是否认证 |
| full_text | 推文内容（支持长推文）|
| lang | 语言 |
| media_info | 媒体信息 JSON（含最高清视频 URL）|
| urls_info | 链接信息 JSON |
| reply_to_tweet_id | 回复的推文 ID |
| reply_to_user_id | 回复的用户 ID |
| quoted_tweet_id | 引用的推文 ID |
| likes | 点赞数 |
| retweets | 转发数 |
| replies | 回复数 |
| quotes | 引用数 |
| bookmarks | 收藏数 |
| views | 浏览量 |
| my_favorited | 我是否点赞 |
| my_bookmarked | 我是否收藏 |
| my_retweeted | 我是否转发 |
| is_my_reply | 是否是我的评论 |
| created_at | 发布时间 |
| synced_at | 同步时间 |
| sync_account_id | 同步账号 ID |

## 注意事项

- 自动滚动刷新页面后默认关闭，需要手动开启
- 没有设置关注用户且没有开启任何互动开关时，不会同步任何推文
- 建议自动滚动间隔设置大一点（8~15秒），避免触发 Twitter 限流

## License

MIT
