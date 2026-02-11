const express = require('express');
const http = require('http');
const socketIO = require('socket.io');
const cors = require('cors');
const axios = require('axios');

const app = express();
const server = http.createServer(app);
const io = socketIO(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

app.use(cors());
app.use(express.json());

// ==================== 数据存储 ====================
const users = new Map();           // userId -> user对象
const bubbles = new Map();         // bubbleId -> bubble对象
const chatrooms = new Map();       // chatroomId -> {messages: [], users: Set}
const friendships = new Map();     // userId -> Set(friendIds)
const privateChats = new Map();    // "userId1_userId2" -> messages[]
const notifications = new Map();   // userId -> [{type, data, time}]
const groupChats = new Map();      // groupId -> {name, members: Set, messages: []}

// 腾讯地图API Key（需要替换成你自己的）
const TENCENT_MAP_KEY = 'OB4BZ-D4W3U-B7VVD-4PJWW-6TKDJ-WPB77';

// ==================== 工具函数 ====================
function generateId(prefix) {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
}

function getChatKey(userId1, userId2) {
    return [userId1, userId2].sort().join('_');
}

function getNotifications(userId) {
    if (!notifications.has(userId)) {
        notifications.set(userId, []);
    }
    return notifications.get(userId);
}

function addNotification(userId, type, data) {
    const userNotifications = getNotifications(userId);
    userNotifications.push({
        type,
        data,
        time: Date.now(),
        id: generateId('notif')
    });
    
    // 通知用户
    const userSocket = Array.from(users.values()).find(u => u.userId === userId);
    if (userSocket && userSocket.socketId) {
        io.to(userSocket.socketId).emit('newNotification', {
            type,
            data,
            time: Date.now()
        });
    }
}

// ==================== HTTP API ====================

// 🔧 功能7&8：腾讯地图地点搜索代理
app.get('/api/search', async (req, res) => {
    const keyword = req.query.keyword;
    const region = req.query.region || '北京';
    
    if (!keyword) {
        return res.json({ status: -1, message: '缺少关键词' });
    }
    
    try {
        const url = `https://apis.map.qq.com/ws/place/v1/search?keyword=${encodeURIComponent(keyword)}&boundary=region(${encodeURIComponent(region)},0)&page_size=10&key=${TENCENT_MAP_KEY}`;
        
        const response = await axios.get(url);
        
        if (response.data && response.data.status === 0) {
            res.json({
                status: 0,
                data: response.data.data || []
            });
        } else {
            res.json({
                status: -1,
                message: '搜索失败',
                error: response.data
            });
        }
    } catch (error) {
        console.error('地点搜索错误:', error.message);
        res.json({
            status: -1,
            message: '搜索服务异常',
            error: error.message
        });
    }
});

// 🔧 功能2：搜索用户（通过ID或昵称）
app.get('/api/users/search', (req, res) => {
    const query = req.query.q;
    if (!query) {
        return res.json({ status: -1, message: '缺少搜索关键词' });
    }
    
    const results = Array.from(users.values())
        .filter(user => 
            user.userId.includes(query) || 
            (user.nickname && user.nickname.includes(query))
        )
        .map(user => ({
            userId: user.userId,
            nickname: user.nickname,
            avatar: user.avatar,
            status: user.status
        }));
    
    res.json({ status: 0, data: results });
});

// 健康检查
app.get('/health', (req, res) => {
    res.json({ 
        status: 'ok', 
        time: new Date().toISOString(),
        users: users.size,
        bubbles: bubbles.size,
        chatrooms: chatrooms.size
    });
});

app.get('/', (req, res) => {
    res.send('MomentMap Server is running!');
});

// ==================== Socket.IO 事件处理 ====================

io.on('connection', (socket) => {
    console.log('🔗 新用户连接:', socket.id);
    
    // 🔧 用户加入
    socket.on('userJoin', (userData) => {
        console.log('👤 用户加入:', userData);
        
        users.set(socket.id, {
            socketId: socket.id,
            userId: userData.id,
            nickname: userData.nickname,
            avatar: userData.avatar,
            phone: userData.phone,
            status: userData.status || 'free'
        });
        
        // 初始化用户数据
        if (!friendships.has(userData.id)) {
            friendships.set(userData.id, new Set());
        }
        
        // 发送在线人数
        io.emit('onlineCount', users.size);
        
        // 发送所有气泡
        socket.emit('allBubbles', Array.from(bubbles.values()));
        
        // 🔧 功能1：发送用户的通知
        const userNotifications = getNotifications(userData.id);
        socket.emit('allNotifications', userNotifications);
    });
    
    // 🔧 发布气泡
    socket.on('publishBubble', (bubbleData) => {
        console.log('📝 发布气泡:', bubbleData.title);
        
        const bubble = {
            ...bubbleData,
            id: generateId('bubble'),
            createdAt: Date.now(),
            likes: new Set(),
            favorites: new Set(),
            comments: []
        };
        
        bubbles.set(bubble.id, bubble);
        
        // 🔧 功能10：建群气泡10分钟无人自动消失
        if (bubble.type === 'group' && bubble.chatroomId) {
            chatrooms.set(bubble.chatroomId, {
                bubbleId: bubble.id,
                messages: [],
                users: new Set(),
                createdAt: Date.now(),
                name: bubble.title
            });
            
            // 10分钟后检查
            setTimeout(() => {
                const chatroom = chatrooms.get(bubble.chatroomId);
                if (chatroom && chatroom.users.size < 2) {
                    console.log('⏰ 群聊无人，删除气泡:', bubble.id);
                    bubbles.delete(bubble.id);
                    chatrooms.delete(bubble.chatroomId);
                    io.emit('bubbleExpired', bubble.id);
                }
            }, 10 * 60 * 1000); // 10分钟
        }
        
        // 广播新气泡
        io.emit('newBubble', bubble);
        
        // 定时删除（如果不是私密帖子）
        if (!bubble.isPrivate && bubble.duration) {
            setTimeout(() => {
                bubbles.delete(bubble.id);
                io.emit('bubbleExpired', bubble.id);
            }, bubble.duration * 1000);
        }
    });
    
    // 🔧 功能1：点赞气泡
    socket.on('likeBubble', ({ bubbleId, userId, userNickname }) => {
        const bubble = bubbles.get(bubbleId);
        if (!bubble) return;
        
        if (!bubble.likes) bubble.likes = new Set();
        bubble.likes.add(userId);
        
        // 通知作者
        if (bubble.author !== userNickname) {
            addNotification(bubble.authorId || bubble.author, 'like', {
                bubbleId: bubbleId,
                bubbleTitle: bubble.title,
                fromUser: userNickname,
                fromUserId: userId
            });
        }
        
        socket.emit('likeSuccess', { bubbleId });
    });
    
    // 🔧 功能1：收藏气泡
    socket.on('favoriteBubble', ({ bubbleId, userId, userNickname }) => {
        const bubble = bubbles.get(bubbleId);
        if (!bubble) return;
        
        if (!bubble.favorites) bubble.favorites = new Set();
        bubble.favorites.add(userId);
        
        // 通知作者
        if (bubble.author !== userNickname) {
            addNotification(bubble.authorId || bubble.author, 'favorite', {
                bubbleId: bubbleId,
                bubbleTitle: bubble.title,
                fromUser: userNickname,
                fromUserId: userId
            });
        }
        
        socket.emit('favoriteSuccess', { bubbleId });
    });
    
    // 🔧 功能1&4：评论气泡
    socket.on('commentBubble', ({ bubbleId, userId, userNickname, comment }) => {
        const bubble = bubbles.get(bubbleId);
        if (!bubble) return;
        
        if (!bubble.comments) bubble.comments = [];
        
        const commentData = {
            id: generateId('comment'),
            userId,
            userNickname,
            content: comment,
            time: Date.now()
        };
        
        bubble.comments.push(commentData);
        
        // 通知作者
        if (bubble.author !== userNickname) {
            addNotification(bubble.authorId || bubble.author, 'comment', {
                bubbleId: bubbleId,
                bubbleTitle: bubble.title,
                fromUser: userNickname,
                fromUserId: userId,
                comment: comment
            });
        }
        
        // 广播评论更新
        io.emit('bubbleCommentAdded', {
            bubbleId,
            comment: commentData
        });
        
        socket.emit('commentSuccess', { bubbleId, comment: commentData });
    });
    
    // 🔧 功能2：添加好友
    socket.on('addFriend', ({ fromUserId, toUserId, fromUserNickname }) => {
        console.log('👥 添加好友:', fromUserId, '->', toUserId);
        
        // 双向添加
        if (!friendships.has(fromUserId)) {
            friendships.set(fromUserId, new Set());
        }
        if (!friendships.has(toUserId)) {
            friendships.set(toUserId, new Set());
        }
        
        friendships.get(fromUserId).add(toUserId);
        friendships.get(toUserId).add(fromUserId);
        
        // 通知对方
        addNotification(toUserId, 'friendRequest', {
            fromUser: fromUserNickname,
            fromUserId: fromUserId
        });
        
        socket.emit('addFriendSuccess', { userId: toUserId });
        
        // 通知双方更新好友列表
        const fromSocket = Array.from(users.values()).find(u => u.userId === fromUserId);
        const toSocket = Array.from(users.values()).find(u => u.userId === toUserId);
        
        if (fromSocket) {
            io.to(fromSocket.socketId).emit('friendListUpdate');
        }
        if (toSocket) {
            io.to(toSocket.socketId).emit('friendListUpdate');
        }
    });
    
    // 🔧 功能3：创建群聊
    socket.on('createGroupChat', ({ groupName, members, creatorId, creatorNickname }) => {
        const groupId = generateId('group');
        
        const group = {
            id: groupId,
            name: groupName || '未命名群聊',
            members: new Set([creatorId, ...members]),
            messages: [],
            createdAt: Date.now(),
            creator: creatorId
        };
        
        groupChats.set(groupId, group);
        
        // 通知所有成员
        group.members.forEach(memberId => {
            addNotification(memberId, 'groupInvite', {
                groupId: groupId,
                groupName: group.name,
                fromUser: creatorNickname
            });
            
            const memberSocket = Array.from(users.values()).find(u => u.userId === memberId);
            if (memberSocket) {
                io.to(memberSocket.socketId).emit('groupChatCreated', {
                    groupId,
                    groupName: group.name,
                    members: Array.from(group.members)
                });
            }
        });
        
        socket.emit('createGroupSuccess', { groupId, groupName: group.name });
    });
    
    // 🔧 群聊消息
    socket.on('sendGroupMessage', ({ groupId, userId, userNickname, message }) => {
        const group = groupChats.get(groupId);
        if (!group) {
            socket.emit('error', { message: '群聊不存在' });
            return;
        }
        
        const msgData = {
            id: generateId('msg'),
            userId,
            nickname: userNickname,
            content: message,
            time: Date.now()
        };
        
        group.messages.push(msgData);
        
        // 发送给所有群成员
        group.members.forEach(memberId => {
            const memberSocket = Array.from(users.values()).find(u => u.userId === memberId);
            if (memberSocket) {
                io.to(memberSocket.socketId).emit('groupMessage', {
                    groupId,
                    message: msgData
                });
            }
        });
    });
    
    // 🔧 功能5：私聊消息
    socket.on('sendPrivateMessage', ({ fromUserId, toUserId, fromUserNickname, message }) => {
        const chatKey = getChatKey(fromUserId, toUserId);
        
        if (!privateChats.has(chatKey)) {
            privateChats.set(chatKey, []);
        }
        
        const msgData = {
            id: generateId('msg'),
            from: fromUserId,
            fromNickname: fromUserNickname,
            to: toUserId,
            content: message,
            time: Date.now()
        };
        
        privateChats.get(chatKey).push(msgData);
        
        // 发送给接收者
        const toSocket = Array.from(users.values()).find(u => u.userId === toUserId);
        if (toSocket) {
            io.to(toSocket.socketId).emit('privateMessage', msgData);
        }
        
        // 确认发送成功
        socket.emit('privateMessageSent', msgData);
    });
    
    // 🔧 功能6：转发气泡
    socket.on('forwardBubble', ({ bubbleId, fromUserId, toUserId, fromUserNickname }) => {
        const bubble = bubbles.get(bubbleId);
        if (!bubble) {
            socket.emit('error', { message: '气泡不存在' });
            return;
        }
        
        const chatKey = getChatKey(fromUserId, toUserId);
        
        if (!privateChats.has(chatKey)) {
            privateChats.set(chatKey, []);
        }
        
        const forwardMsg = {
            id: generateId('msg'),
            from: fromUserId,
            fromNickname: fromUserNickname,
            to: toUserId,
            content: `[转发] ${bubble.title}`,
            type: 'forward',
            bubbleData: {
                id: bubble.id,
                title: bubble.title,
                content: bubble.content,
                type: bubble.type
            },
            time: Date.now()
        };
        
        privateChats.get(chatKey).push(forwardMsg);
        
        // 发送给接收者
        const toSocket = Array.from(users.values()).find(u => u.userId === toUserId);
        if (toSocket) {
            io.to(toSocket.socketId).emit('privateMessage', forwardMsg);
        }
        
        socket.emit('forwardSuccess', { toUserId });
    });
    
    // 获取私聊历史
    socket.on('getPrivateChat', ({ userId1, userId2 }) => {
        const chatKey = getChatKey(userId1, userId2);
        const messages = privateChats.get(chatKey) || [];
        socket.emit('privateChatHistory', messages);
    });
    
    // 获取好友列表
    socket.on('getFriendsList', ({ userId }) => {
        const friendIds = friendships.get(userId) || new Set();
        const friends = Array.from(friendIds).map(friendId => {
            const friendSocket = Array.from(users.values()).find(u => u.userId === friendId);
            return {
                userId: friendId,
                nickname: friendSocket ? friendSocket.nickname : '未知用户',
                avatar: friendSocket ? friendSocket.avatar : '👤',
                status: friendSocket ? friendSocket.status : 'offline'
            };
        });
        socket.emit('friendsList', friends);
    });
    
    // 获取群聊列表
    socket.on('getGroupChats', ({ userId }) => {
        const groups = Array.from(groupChats.values())
            .filter(group => group.members.has(userId))
            .map(group => ({
                id: group.id,
                name: group.name,
                memberCount: group.members.size,
                lastMessage: group.messages[group.messages.length - 1] || null
            }));
        socket.emit('groupChatsList', groups);
    });
    
    // 获取群聊消息历史
    socket.on('getGroupMessages', ({ groupId }) => {
        const group = groupChats.get(groupId);
        if (group) {
            socket.emit('groupMessagesHistory', {
                groupId,
                messages: group.messages
            });
        }
    });
    
    // 🔧 加入聊天室
    socket.on('joinChatroom', ({ chatroomId, userId, userNickname }) => {
        if (!chatrooms.has(chatroomId)) {
            chatrooms.set(chatroomId, {
                messages: [],
                users: new Set(),
                createdAt: Date.now()
            });
        }
        
        const chatroom = chatrooms.get(chatroomId);
        chatroom.users.add(userId);
        
        socket.join(chatroomId);
        
        // 发送历史消息
        socket.emit('chatroomHistory', chatroom.messages);
        
        // 通知在线人数
        io.to(chatroomId).emit('chatroomOnline', chatroom.users.size);
        
        console.log(`👤 ${userNickname} 加入聊天室 ${chatroomId}`);
    });
    
    // 🔧 聊天室消息
    socket.on('chatroomMessage', ({ chatroomId, userId, userNickname, message }) => {
        const chatroom = chatrooms.get(chatroomId);
        if (!chatroom) return;
        
        const msgData = {
            userId,
            nickname: userNickname,
            content: message,
            time: Date.now()
        };
        
        chatroom.messages.push(msgData);
        
        io.to(chatroomId).emit('chatroomMessage', msgData);
    });
    
    // 🔧 离开聊天室
    socket.on('leaveChatroom', ({ chatroomId, userId }) => {
        const chatroom = chatrooms.get(chatroomId);
        if (chatroom) {
            chatroom.users.delete(userId);
            socket.leave(chatroomId);
            io.to(chatroomId).emit('chatroomOnline', chatroom.users.size);
        }
    });
    
    // 🔧 断开连接
    socket.on('disconnect', () => {
        console.log('❌ 用户断开:', socket.id);
        
        // 从所有聊天室移除
        chatrooms.forEach((chatroom, chatroomId) => {
            const user = users.get(socket.id);
            if (user) {
                chatroom.users.delete(user.userId);
                io.to(chatroomId).emit('chatroomOnline', chatroom.users.size);
            }
        });
        
        users.delete(socket.id);
        io.emit('onlineCount', users.size);
    });
});

// ==================== 启动服务器 ====================
const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
    console.log(`
    ========================================
    🚀 MomentMap 服务器已启动
    📡 端口: ${PORT}
    🌍 访问: http://localhost:${PORT}
    ⏰ 时间: ${new Date().toLocaleString()}
    ========================================
    `);
});

// 定期清理过期数据
setInterval(() => {
    const now = Date.now();
    let deletedCount = 0;
    
    bubbles.forEach((bubble, id) => {
        if (!bubble.isPrivate && bubble.duration && 
            (now - bubble.createdAt) > bubble.duration * 1000) {
            bubbles.delete(id);
            io.emit('bubbleExpired', id);
            deletedCount++;
        }
    });
    
    if (deletedCount > 0) {
        console.log(`🗑️ 清理了 ${deletedCount} 个过期气泡`);
    }
}, 60000); // 每分钟清理一次
