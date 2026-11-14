import axios from "axios";

export const sendOtp = async (mobile) => {
  return axios.post("https://control.msg91.com/api/v5/otp", {
    mobile,
    template_id: process.env.MSG91_TEMPLATE_ID,
  }, {
    headers: { authkey: process.env.MSG91_AUTH_KEY }
  });
};

export const verifyOtp = async (mobile, otp) => {
  return axios.get(
    `https://control.msg91.com/api/v5/otp/verify`,
    {
      params: { mobile, otp },
      headers: { authkey: process.env.MSG91_AUTH_KEY }
    }
  );
};