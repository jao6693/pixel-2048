#!/bin/bash

# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

echo "--- Initializing Pixel 2048 Environment ---"

if ! command -v node &> /dev/null; then
  echo "Error: Node.js is not installed. Please install Node.js to continue."
  exit 1
fi

if ! command -v npm &> /dev/null; then
  echo "Error: npm is not installed. Please install npm to continue."
  exit 1
fi

echo "Node version: $(node -v)"
echo "npm version: $(npm -v)"

echo "Installing dependencies..."
npm install

echo "Installing Playwright Chromium dependencies..."
npx playwright install --with-deps chromium || true

echo "--- Setup Complete! Run 'npm run dev' to start the local development server. ---"
