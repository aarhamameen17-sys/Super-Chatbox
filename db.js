// db.js
import mysql from 'mysql2/promise';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import { config } from './config.js'; // make sure config.js exports `config`

// MySQL connection
export const dbMySQL = await mysql.createConnection({
    host: config.MYSQL_HOST,
    user: config.MYSQL_USER,
    password: config.MYSQL_PASSWORD,
    database: config.MYSQL_DATABASE,
});

// SQLite connection
export const dbSQLite = await open({
    filename: config.SQLITE_PATH,
    driver: sqlite3.Database
});