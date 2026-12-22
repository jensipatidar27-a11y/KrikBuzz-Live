Frontend: public/ me HTML/CSS/JS - Login, Live Score UI
Backend: server.js - Express server + Socket.io for real-time updates
Flow: User -> Frontend -> Socket.io -> Server -> All users ko live update
Data: In-memory match state (score, wickets, overs, ball history)