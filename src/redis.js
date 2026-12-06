const Redis = require('ioredis');

let redis;

function initRedis() {
  const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379/0';
  redis = new Redis(redisUrl);
  
  redis.on('connect', () => {
    console.log('Connected to Redis');
  });

  redis.on('error', (err) => {
    console.error('Redis connection error:', err);
  });

  return redis;
}

const redisClient = {
  get client() {
    return redis;
  },

  // Debounce an item
  debounce: async (domain, entityTypeId, itemId) => {
    const runId = Date.now().toString();
    const activeKey = `active:${domain}:${entityTypeId}:${itemId}`;
    
    // Set current active run ID with a TTL of 60 seconds (safe margin)
    await redis.set(activeKey, runId, 'EX', 60);
    
    // Add to delayed queue (sorted set) with execution time in score (current time + 5 seconds)
    const task = JSON.stringify({ domain, entityTypeId, itemId, runId });
    const executeAt = Date.now() + 5000;
    
    await redis.zadd('debounce_queue', executeAt, task);
    return runId;
  },

  // Get active run ID
  getActiveRunId: async (domain, entityTypeId, itemId) => {
    const activeKey = `active:${domain}:${entityTypeId}:${itemId}`;
    return await redis.get(activeKey);
  },

  // Remove from active tracking
  clearActive: async (domain, entityTypeId, itemId) => {
    const activeKey = `active:${domain}:${entityTypeId}:${itemId}`;
    await redis.del(activeKey);
  },

  // Pull tasks ready for execution
  pullTasks: async () => {
    const now = Date.now();
    // Get all tasks with execute time <= now
    const tasks = await redis.zrangebyscore('debounce_queue', 0, now);
    if (tasks.length > 0) {
      // Remove these tasks from queue
      await redis.zremrangebyscore('debounce_queue', 0, now);
    }
    return tasks.map(t => JSON.parse(t));
  },

  // License cache methods
  cacheLicense: async (domain, status) => {
    const key = `license:${domain}`;
    // Cache for 1 hour
    await redis.set(key, status, 'EX', 3600);
  },

  getCachedLicense: async (domain) => {
    const key = `license:${domain}`;
    return await redis.get(key);
  },

  clearCachedLicense: async (domain) => {
    const key = `license:${domain}`;
    await redis.del(key);
  },

  // Rate Limiting: daily webhook event counter
  incrementDailyCount: async (domain) => {
    const today = new Date().toISOString().split('T')[0];
    const key = `rate:${domain}:${today}`;
    
    const count = await redis.incr(key);
    if (count === 1) {
      // Set expiration to 28 hours (covering the next day slightly)
      await redis.expire(key, 100800);
    }
    return count;
  },

  getDailyCount: async (domain) => {
    const today = new Date().toISOString().split('T')[0];
    const key = `rate:${domain}:${today}`;
    const val = await redis.get(key);
    return val ? parseInt(val, 10) : 0;
  }
};

module.exports = {
  initRedis,
  redisClient
};
