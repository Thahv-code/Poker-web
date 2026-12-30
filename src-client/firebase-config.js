/**
 * Cấu hình Firebase Web App (lấy từ Firebase Console → Project settings → Your apps).
 *
 * Lưu ý: các khoá trong `firebaseConfig` KHÔNG phải bí mật — chúng được nhúng công khai
 * vào mọi ứng dụng web Firebase. Việc bảo vệ dữ liệu phải dựa vào Firebase Security Rules,
 * App Check và việc bật/tắt đúng sản phẩm trong Firebase Console.
 * Tuyệt đối không đặt server key / mật khẩu admin / JWT secret trong file này.
 */
export const firebaseConfig = {
  apiKey: 'AIzaSyDDnHvaEiyp0j4xvOqsbER0J2EdffHtl-k',
  authDomain: 'poker-web-fac8b.firebaseapp.com',
  projectId: 'poker-web-fac8b',
  storageBucket: 'poker-web-fac8b.firebasestorage.app',
  messagingSenderId: '430387385923',
  appId: '1:430387385923:web:3360f0bd1e3c8b585826f6',
  measurementId: 'G-28FM9R0R6R',
  databaseURL: 'https://poker-web-fac8b-default-rtdb.asia-southeast1.firebasedatabase.app',
};
