export const config = {
  mysql: {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '', // <- this will use the real root password from env
    database: process.env.MYSQL_DATABASE || 'superchatbox_super'
  },
  sqlite: {
    path: process.env.SQLITE_PATH || 'C:/AARHAM/SuperChatbox/SuperChatbox.db'
  },
  sessionSecret: process.env.SESSION_SECRET || 'b0d3ef7af760622a29f203c45c61e44492f5aff2d4bd5adb8ce2ee29aa9eb5c9feffb68a83d441e1665de4756c31aa5b8f0d29745bcd61d81e0003ab6a93570b',
  huggingFaceApiKey: process.env.HUGGING_FACE_API_KEY || ''
};