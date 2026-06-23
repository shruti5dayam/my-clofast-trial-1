require('dotenv').config();
const neo4j = require('neo4j-driver');

function required(name) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(`Missing ${name}. Add it to your .env file.`);
  }
  return value.trim();
}

const uri = required('NEO4J_URI');
const user = required('NEO4J_USER');
const password = required('NEO4J_PASSWORD');

const driver = neo4j.driver(uri, neo4j.auth.basic(user, password));

module.exports = driver;

